// @ts-check
import { types } from 'node:util';
import {
  resolveEntityMetadata,
  serializeColumnValue,
  hydrateColumnValue,
  hydrateEntityRow,
  extractDecodedJsonFields,
  generateColumnDefault,
  cloneColumnDefault,
} from './entity.js';
import { isSqlFragment, compileSql } from './sql-tag.js';
import { compileWhere } from './where-compiler.js';
import {
  collectScopeWhereEntries,
  applyScopeMutationHook,
  inspectScopeConditionColumns,
  isScopeDisabled,
} from './scopes.js';
import { QueryBuilder } from './query-builder.js';
import { inList, eq, and, or, isNull, isLogicalOperator, isFilterOperator } from './operators.js';
import {
  EntityNotFoundError,
  OptimisticLockError,
  QueryError,
  ScopeError,
  TransactionError,
} from './errors.js';
import { assertSafeKey, toSafePlainObject, quoteTableName, serializePkPart, fromIsoTimestamp } from './utils.js';

const IN_CHUNK_SIZE = 400;
const MAX_BATCH_PARAMS_SQLITE = 900;
const MAX_BATCH_PARAMS_DEFAULT = 4000;
const HYDRATE_SKIP_JSON = Object.freeze({ skipJsonParse: true });
const HYDRATE_PARSE_JSON = Object.freeze({ skipJsonParse: false });

/**
 * Returns the maximum safe parameter count per batched SQL statement for a given dialect.
 * Keeps SQLite safely below its historical 999-variable build ceiling and Postgres/MySQL
 * well below their 65,535 wire-protocol parameter ceilings.
 * @param {any} dialect
 * @returns {number}
 */
function getMaxBatchParams(dialect) {
  return dialect?.name === 'sqlite' ? MAX_BATCH_PARAMS_SQLITE : MAX_BATCH_PARAMS_DEFAULT;
}

/**
 * Checks whether any active, applicable scope defines a mutation hook (`beforeInsert` / `beforeUpdate`).
 * Avoids per-row object allocations in bulk paths when no scope mutation hooks apply.
 * @param {Map<string, any>} scopesMap
 * @param {any} entityMeta
 * @param {'beforeInsert' | 'beforeUpdate'} hookName
 * @param {Record<string, any>} [options]
 * @returns {boolean}
 */
function hasActiveScopeHook(scopesMap, entityMeta, hookName, options = {}) {
  for (const [scopeName, scope] of scopesMap.entries()) {
    if (isScopeDisabled(scopeName, options)) continue;
    if (typeof scope.appliesTo === 'function' && !scope.appliesTo(entityMeta)) continue;
    if (typeof scope[hookName] === 'function') return true;
  }
  return false;
}

/**
 * Pre-compiles equality scope checks from `activeScopeEntries` once per batch so bulk
 * insert/upsert validates every row identically without re-inspecting scope ASTs per row.
 * @param {any} entityMeta
 * @param {Array<{ scopeName: string, builtIn: boolean, failClosed: boolean, condition: any }>} activeScopeEntries
 * @returns {Array<{ scopeName: string, colDef: any, expectedValues: unknown[] }>}
 */
function compileInsertScopeChecks(entityMeta, activeScopeEntries) {
  /** @type {Array<{ scopeName: string, colDef: any, expectedValues: unknown[] }>} */
  const checks = [];
  for (const sc of activeScopeEntries) {
    if (sc.builtIn) continue;
    const info = inspectScopeConditionColumns(sc.condition, entityMeta);
    for (const [colName, expectedValues] of info.eqValues.entries()) {
      const colDef = entityMeta.getColumn(colName);
      if (!colDef) continue;
      checks.push({ scopeName: sc.scopeName, colDef, expectedValues });
    }
  }
  return checks;
}

/**
 * Validates one payload against pre-compiled scope equality checks.
 * @param {any} entityMeta
 * @param {Record<string, any>} payload
 * @param {Array<{ scopeName: string, colDef: any, expectedValues: unknown[] }>} checks
 * @param {any} dialect
 */
function enforceCompiledInsertScopeChecks(entityMeta, payload, checks, dialect) {
  for (let i = 0; i < checks.length; i += 1) {
    const check = checks[i];
    const colDef = check.colDef;
    const hasProp = Object.prototype.hasOwnProperty.call(payload, colDef.propertyName);
    const supplied = hasProp ? payload[colDef.propertyName] : undefined;
    if (supplied === undefined) {
      throw new ScopeError(
        check.scopeName,
        `Scope "${check.scopeName}" requires scoped column "${colDef.propertyName}" on entity "${entityMeta.name}" to match the active scope.`
      );
    }
    const expectedValues = check.expectedValues;
    for (let j = 0; j < expectedValues.length; j += 1) {
      if (!valuesMatchForColumn(colDef, supplied, expectedValues[j], dialect)) {
        throw new ScopeError(
          check.scopeName,
          `Scope "${check.scopeName}" forbids inserting scoped column "${colDef.propertyName}" on entity "${entityMeta.name}" with a conflicting value.`
        );
      }
    }
  }
}

/**
 * Hydrates a raw row using a pre-fetched column list (avoiding per-row `meta.getColumns()` allocations in batch paths).
 * @param {any} meta
 * @param {any[]} allCols
 * @param {Record<string, unknown>} row
 * @param {{ skipJsonParse?: boolean, decodedJsonFields?: Set<string> | null, omitHidden?: boolean }} [opts]
 */
function hydrateRowWithCols(meta, allCols, row, opts = {}) {
  const target = meta.target ? new /** @type {any} */ (meta.target)() : {};
  const decodedJsonFields = opts.decodedJsonFields ?? null;
  const skipAllJson = Boolean(opts.skipJsonParse);
  const omitHidden = Boolean(opts.omitHidden);
  for (let i = 0; i < allCols.length; i += 1) {
    const colDef = allCols[i];
    if (omitHidden && colDef.select === false) {
      if (meta.target) delete target[colDef.propertyName];
      continue;
    }
    const colKey = colDef.columnName;
    if (Object.prototype.hasOwnProperty.call(row, colKey)) {
      const skipJsonParse = skipAllJson || Boolean(decodedJsonFields && decodedJsonFields.has(colKey));
      target[colDef.propertyName] = hydrateColumnValue(
        colDef,
        row[colKey],
        skipJsonParse ? HYDRATE_SKIP_JSON : HYDRATE_PARSE_JSON
      );
    } else {
      const propKey = colDef.propertyName;
      if (propKey !== colKey && Object.prototype.hasOwnProperty.call(row, propKey)) {
        const skipJsonParse = skipAllJson || Boolean(decodedJsonFields && decodedJsonFields.has(propKey));
        target[propKey] = hydrateColumnValue(
          colDef,
          row[propKey],
          skipJsonParse ? HYDRATE_SKIP_JSON : HYDRATE_PARSE_JSON
        );
      } else if (meta.target && colDef.select === false) {
        delete target[colDef.propertyName];
      }
    }
  }
  return target;
}

/**
 * Builds the `VALUES (...), (...)` placeholder list for `rowCount` rows of `colCount` columns.
 * Uses fast repeated tuple construction for positional `?` dialects (MySQL, SQLite) and
 * sequential numbered placeholders (`$1..$N`) for indexed dialects (PostgreSQL).
 * @param {any} dialect
 * @param {number} rowCount
 * @param {number} colCount
 * @param {number} [startIndex=1]
 * @returns {{ sql: string, nextIndex: number }}
 */
function buildMultiRowPlaceholders(dialect, rowCount, colCount, startIndex = 1) {
  const totalParams = rowCount * colCount;
  const isPositional =
    dialect.placeholder(startIndex) === '?' &&
    (totalParams <= 1 || dialect.placeholder(startIndex + 1) === '?');
  if (isPositional) {
    const singleTuple = `(${new Array(colCount).fill('?').join(', ')})`;
    return {
      sql: new Array(rowCount).fill(singleTuple).join(', '),
      nextIndex: startIndex + totalParams,
    };
  }
  let idx = startIndex;
  /** @type {string[]} */
  const tuples = new Array(rowCount);
  for (let r = 0; r < rowCount; r += 1) {
    /** @type {string[]} */
    const rowPhs = new Array(colCount);
    for (let c = 0; c < colCount; c += 1) {
      rowPhs[c] = dialect.placeholder(idx++);
    }
    tuples[r] = `(${rowPhs.join(', ')})`;
  }
  return {
    sql: tuples.join(', '),
    nextIndex: idx,
  };
}

const AMBIGUOUS_CI_KEY = Symbol('nulweld.orm.ambiguousCiKey');
const DECIMAL_PARTS_RE = /^([+-]?)(?:(\d+)(?:\.(\d*))?|\.(\d+))$/;
const DATE_ONLY_OR_LOCAL_RE = /^(\d{4}-\d{2}-\d{2})(?:[T\s]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?)?$/;

/**
 * Checks whether a column stores character/text data that may be matched case-insensitively
 * by database collations (e.g. SQLite `COLLATE NOCASE`, MySQL `utf8mb4_0900_ai_ci`).
 * @param {any} colDef
 * @returns {boolean}
 */
function isTextLikeConflictCol(colDef) {
  const kind = colDef?.kind;
  return (
    kind === 'varchar' ||
    kind === 'text' ||
    kind === 'char' ||
    kind === 'string' ||
    kind === 'enum' ||
    kind === 'uuid'
  );
}

/**
 * Normalizes a decimal string (e.g. `'10'`, `'10.5'`, `'+10.00'`, `'-0.00'`, `'0010.500'`)
 * to canonical fixed-scale form (exact BigInt half-away-from-zero rounding when `scale` is set,
 * or trimmed fractional zeros when `scale` is null for unconstrained Postgres `NUMERIC`).
 * @param {string} raw
 * @param {number | null} scale
 * @returns {string}
 */
function canonicalizeDecimalString(raw, scale) {
  const trimmed = raw.trim();
  const match = DECIMAL_PARTS_RE.exec(trimmed);
  if (!match) return trimmed;
  let neg = match[1] === '-';
  let intDigits = (match[2] ?? '0').replace(/^0+/, '') || '0';
  let fracDigits = match[3] ?? match[4] ?? '';

  if (scale === null) {
    fracDigits = fracDigits.replace(/0+$/, '');
    if (intDigits === '0' && fracDigits.length === 0) neg = false;
    return `${neg ? '-' : ''}${intDigits}${fracDigits.length > 0 ? `.${fracDigits}` : ''}`;
  }

  if (fracDigits.length < scale) {
    fracDigits = fracDigits.padEnd(scale, '0');
  } else if (fracDigits.length > scale) {
    const kept = fracDigits.slice(0, scale);
    const nextDigit = fracDigits.charCodeAt(scale) - 48;
    if (nextDigit >= 5) {
      const incremented = (BigInt(intDigits + kept) + 1n).toString();
      if (scale === 0) {
        intDigits = incremented;
        fracDigits = '';
      } else {
        const padded = incremented.padStart(scale + 1, '0');
        intDigits = padded.slice(0, -scale);
        fracDigits = padded.slice(-scale);
      }
    } else {
      fracDigits = kept;
    }
  }

  const isZero = intDigits === '0' && (fracDigits.length === 0 || /^0+$/.test(fracDigits));
  if (isZero) neg = false;
  return `${neg ? '-' : ''}${intDigits}${scale > 0 ? `.${fracDigits}` : ''}`;
}

/**
 * Normalizes a `date` column value (`Date`, ISO timestamp, or `'YYYY-MM-DD'`) to canonical `'YYYY-MM-DD'`.
 * @param {unknown} val
 * @returns {unknown}
 */
function canonicalizeDateOnly(val) {
  if (typeof val === 'string') {
    const trimmed = val.trim();
    const localMatch = DATE_ONLY_OR_LOCAL_RE.exec(trimmed);
    if (localMatch) return localMatch[1];
    const dt = fromIsoTimestamp(trimmed);
    if (dt && !Number.isNaN(Date.prototype.getTime.call(dt))) {
      const iso = Date.prototype.toISOString.call(dt);
      const tIdx = iso.indexOf('T');
      return tIdx !== -1 ? iso.slice(0, tIdx) : iso;
    }
    return trimmed;
  }
  const dt = types.isDate(val) ? val : fromIsoTimestamp(val);
  if (dt && !Number.isNaN(Date.prototype.getTime.call(dt))) {
    const iso = Date.prototype.toISOString.call(dt);
    const tIdx = iso.indexOf('T');
    return tIdx !== -1 ? iso.slice(0, tIdx) : iso;
  }
  return val;
}

/**
 * Serializes and canonicalizes a column value so DB-equivalent representations
 * (decimal scale/sign/leading zeros, uppercase/lowercase UUIDs on Postgres, Date vs `'YYYY-MM-DD'` dates,
 * Date vs ISO timestamps) produce identical keys before and after DB round-trip.
 * @param {any} colDef
 * @param {unknown} val
 * @param {any} dialect
 * @param {boolean} [caseInsensitiveText=false]
 * @returns {unknown}
 */
function canonicalizeConflictValue(colDef, val, dialect, caseInsensitiveText = false) {
  const serialized = serializeColumnValue(colDef, val, dialect);
  if (serialized === null || serialized === undefined) return serialized;
  const kind = colDef.kind;
  if (kind === 'decimal' || kind === 'numeric') {
    const scale =
      typeof colDef.scale === 'number' && Number.isSafeInteger(colDef.scale) && colDef.scale >= 0
        ? colDef.scale
        : dialect?.name === 'postgres'
          ? null
          : 2;
    return canonicalizeDecimalString(String(serialized), scale);
  }
  if (kind === 'uuid' && typeof serialized === 'string') {
    if (dialect?.name === 'postgres') {
      const trimmed = serialized.trim();
      const unwrapped = trimmed.startsWith('{') && trimmed.endsWith('}') ? trimmed.slice(1, -1) : trimmed;
      const hex = unwrapped.replace(/-/g, '');
      if (/^[0-9a-fA-F]{32}$/.test(hex)) {
        const lower = hex.toLowerCase();
        return `${lower.slice(0, 8)}-${lower.slice(8, 12)}-${lower.slice(12, 16)}-${lower.slice(16, 20)}-${lower.slice(20)}`;
      }
      return trimmed.toLowerCase();
    }
    return caseInsensitiveText ? serialized.toLowerCase() : serialized;
  }
  if (kind === 'date') {
    return canonicalizeDateOnly(serialized);
  }
  if (kind === 'datetime' || kind === 'timestamp') {
    const dt = types.isDate(serialized) ? serialized : fromIsoTimestamp(serialized);
    if (dt && !Number.isNaN(Date.prototype.getTime.call(dt))) {
      return Date.prototype.toISOString.call(dt);
    }
    return serialized;
  }
  if (caseInsensitiveText && typeof serialized === 'string' && isTextLikeConflictCol(colDef)) {
    return serialized.toLowerCase();
  }
  return serialized;
}

/**
 * Computes a collision-free serialized conflict key string for a row/payload.
 * Returns `null` if any conflict column value is `undefined` or `null`.
 * @param {any[]} conflictColDefs
 * @param {Record<string, any>} obj
 * @param {any} dialect
 * @param {boolean} [caseInsensitiveText=false]
 * @returns {string | null}
 */
function computeRowConflictKey(conflictColDefs, obj, dialect, caseInsensitiveText = false) {
  if (conflictColDefs.length === 1) {
    const colDef = conflictColDefs[0];
    const val = obj[colDef.propertyName];
    if (val === undefined || val === null) return null;
    return serializePkPart(canonicalizeConflictValue(colDef, val, dialect, caseInsensitiveText));
  }
  /** @type {string[]} */
  const parts = new Array(conflictColDefs.length);
  for (let i = 0; i < conflictColDefs.length; i += 1) {
    const colDef = conflictColDefs[i];
    const val = obj[colDef.propertyName];
    if (val === undefined || val === null) return null;
    parts[i] = serializePkPart(canonicalizeConflictValue(colDef, val, dialect, caseInsensitiveText));
  }
  return JSON.stringify(parts);
}

/**
 * Correlates batch upsert entries against returned/fetched rows using:
 * 1) exact canonical conflict-key match,
 * 2) safe unambiguous case-insensitive fallback for text conflict columns (MySQL CI / PG CITEXT / SQLite NOCASE),
 * 3) unambiguous residual matching when remaining unmatched rows match remaining unmatched entries in count
 *    (1:1 always; multi-row only when `allowOrderedMultiResidual` is true, i.e. `RETURNING` order).
 * @param {Array<{ payload: Record<string, any>, conflictKey: string }>} entries
 * @param {Map<string, any>} byKey
 * @param {Map<string, any> | null} byCiKey
 * @param {any[]} conflictColDefs
 * @param {any} dialect
 * @param {{ rows?: any[], allowOrderedMultiResidual?: boolean }} [residualOpts]
 * @returns {{ matched: Array<any | undefined>, matchedCount: number }}
 */
function correlateEntriesByConflictKey(entries, byKey, byCiKey, conflictColDefs, dialect, residualOpts = {}) {
  const len = entries.length;
  /** @type {Array<any | undefined>} */
  const matched = new Array(len).fill(undefined);
  /** @type {Set<any>} */
  const claimedRows = new Set();
  let matchedCount = 0;

  for (let i = 0; i < len; i += 1) {
    const entry = entries[i];
    if (byKey.has(entry.conflictKey)) {
      const row = byKey.get(entry.conflictKey);
      matched[i] = row;
      claimedRows.add(row);
      matchedCount += 1;
    }
  }

  if (matchedCount < len && byCiKey && byCiKey.size > 0) {
    /** @type {Map<string, number>} */
    const chunkCiCounts = new Map();
    /** @type {Array<string | null>} */
    const chunkCiKeys = new Array(len);
    for (let i = 0; i < len; i += 1) {
      const ciKey = computeRowConflictKey(conflictColDefs, entries[i].payload, dialect, true);
      chunkCiKeys[i] = ciKey;
      if (ciKey !== null) {
        chunkCiCounts.set(ciKey, (chunkCiCounts.get(ciKey) ?? 0) + 1);
      }
    }
    for (let i = 0; i < len; i += 1) {
      if (matched[i] !== undefined) continue;
      const ciKey = chunkCiKeys[i];
      if (ciKey === null || chunkCiCounts.get(ciKey) !== 1) continue;
      const candidate = byCiKey.get(ciKey);
      if (candidate !== undefined && candidate !== AMBIGUOUS_CI_KEY && !claimedRows.has(candidate)) {
        matched[i] = candidate;
        claimedRows.add(candidate);
        matchedCount += 1;
      }
    }
  }

  const allRows = residualOpts?.rows;
  if (matchedCount < len && Array.isArray(allRows) && allRows.length > 0) {
    /** @type {number[]} */
    const unmatchedEntryIndices = [];
    for (let i = 0; i < len; i += 1) {
      if (matched[i] === undefined) unmatchedEntryIndices.push(i);
    }
    /** @type {any[]} */
    const unmatchedRows = [];
    for (let i = 0; i < allRows.length; i += 1) {
      if (!claimedRows.has(allRows[i])) unmatchedRows.push(allRows[i]);
    }
    if (
      unmatchedRows.length > 0 &&
      unmatchedRows.length === unmatchedEntryIndices.length &&
      (unmatchedRows.length === 1 || Boolean(residualOpts.allowOrderedMultiResidual))
    ) {
      for (let i = 0; i < unmatchedEntryIndices.length; i += 1) {
        const row = unmatchedRows[i];
        matched[unmatchedEntryIndices[i]] = row;
        claimedRows.add(row);
        matchedCount += 1;
      }
    }
  }

  return { matched, matchedCount };
}

/**
 * Extracts scope-override options (`unscoped` and `withoutScopes`) so internal follow-up queries
 * never silently drop caller-requested scope bypasses.
 * @param {Record<string, any> | undefined} options
 */
function pickScopeOpts(options) {
  /** @type {Record<string, any>} */
  const out = {};
  if (options?.unscoped !== undefined) out.unscoped = options.unscoped;
  if (options?.withoutScopes !== undefined) out.withoutScopes = options.withoutScopes;
  return out;
}

/**
 * Compares two values for a given entity column, normalizing via dialect serialization
 * so equivalent representations (e.g. Date vs ISO string, bigint vs int, Buffer vs Uint8Array) match cleanly.
 * @param {any} colDef
 * @param {unknown} actual
 * @param {unknown} expected
 * @param {any} dialect
 * @returns {boolean}
 */
function valuesMatchForColumn(colDef, actual, expected, dialect) {
  if (Object.is(actual, expected)) return true;
  if (actual === null || actual === undefined || expected === null || expected === undefined) {
    return false;
  }
  try {
    const serA = canonicalizeConflictValue(colDef, actual, dialect, false);
    const serE = canonicalizeConflictValue(colDef, expected, dialect, false);
    return serializePkPart(serA) === serializePkPart(serE);
  } catch {
    return false;
  }
}

/**
 * Collects scope-protected columns for active non-built-in scopes (leaving built-in soft-delete unaffected)
 * and throws `ScopeError` if `payload` explicitly attempts to reassign an equality-constrained scope column
 * to a value conflicting with the active scope.
 *
 * @param {any} dataSource
 * @param {any} entityMeta
 * @param {Record<string, any>} payload
 * @param {Record<string, any>} options
 * @returns {Set<string>} DB column names to exclude from UPDATE SET
 */
function enforceUpdateScopeProtection(dataSource, entityMeta, payload, options) {
  const activeScopeEntries = collectScopeWhereEntries(dataSource.scopes, entityMeta, options);
  /** @type {Set<string>} */
  const scopeProtectedCols = new Set();
  const d = dataSource.dialect;

  for (const sc of activeScopeEntries) {
    if (sc.builtIn) continue;
    const info = inspectScopeConditionColumns(sc.condition, entityMeta);
    for (const colName of info.referencedColumns) {
      scopeProtectedCols.add(colName);
    }
    for (const [colName, expectedValues] of info.eqValues.entries()) {
      const colDef = entityMeta.getColumn(colName);
      if (!colDef) continue;
      if (!Object.prototype.hasOwnProperty.call(payload, colDef.propertyName)) continue;
      const supplied = payload[colDef.propertyName];
      if (supplied === undefined) continue;
      for (const expected of expectedValues) {
        if (!valuesMatchForColumn(colDef, supplied, expected, d)) {
          throw new ScopeError(
            sc.scopeName,
            `Scope "${sc.scopeName}" forbids modifying scoped column "${colDef.propertyName}" on entity "${entityMeta.name}" to a conflicting value.`
          );
        }
      }
    }
  }

  return scopeProtectedCols;
}

/**
 * Validates that an INSERT / UPSERT payload satisfies every equality constraint of active non-built-in scopes
 * (leaving built-in soft-delete unaffected). Throws `ScopeError` if any required equality-constrained scope column
 * is missing (`undefined`) or has a value conflicting with the active scope.
 *
 * @param {any} dataSource
 * @param {any} entityMeta
 * @param {Record<string, any>} payload
 * @param {Array<{ scopeName: string, builtIn: boolean, failClosed: boolean, condition: any }>} activeScopeEntries
 */
function enforceInsertScopeProtection(dataSource, entityMeta, payload, activeScopeEntries) {
  const d = dataSource.dialect;

  for (const sc of activeScopeEntries) {
    if (sc.builtIn) continue;
    const info = inspectScopeConditionColumns(sc.condition, entityMeta);
    for (const [colName, expectedValues] of info.eqValues.entries()) {
      const colDef = entityMeta.getColumn(colName);
      if (!colDef) continue;
      const hasProp = Object.prototype.hasOwnProperty.call(payload, colDef.propertyName);
      const supplied = hasProp ? payload[colDef.propertyName] : undefined;
      if (supplied === undefined) {
        throw new ScopeError(
          sc.scopeName,
          `Scope "${sc.scopeName}" requires scoped column "${colDef.propertyName}" on entity "${entityMeta.name}" to match the active scope.`
        );
      }
      for (const expected of expectedValues) {
        if (!valuesMatchForColumn(colDef, supplied, expected, d)) {
          throw new ScopeError(
            sc.scopeName,
            `Scope "${sc.scopeName}" forbids inserting scoped column "${colDef.propertyName}" on entity "${entityMeta.name}" with a conflicting value.`
          );
        }
      }
    }
  }
}

/**
 * Strips columns marked `select: false` from a returned entity object so hidden columns
 * (e.g. `passwordHash`) never leak from `insert()`, `save()`, or `upsert()` on any dialect.
 * @param {any} entityMeta
 * @param {any} entity
 */
function stripHiddenColumns(entityMeta, entity) {
  if (!entity || typeof entity !== 'object') return entity;
  for (const colDef of entityMeta.getColumns()) {
    if (colDef.select === false) {
      delete entity[colDef.propertyName];
    }
  }
  return entity;
}

/**
 * Builds the `RETURNING ...` projection omitting `select: false` columns.
 * @param {any} entityMeta
 * @param {any} dialect
 * @returns {string}
 */
function buildReturningColsSql(entityMeta, dialect) {
  const cols = entityMeta.getColumns().filter((c) => c.select !== false);
  const effective = cols.length > 0 ? cols : entityMeta.getPrimaryColumns();
  return effective.map((c) => dialect.quoteIdent(c.columnName)).join(', ');
}

/**
 * Splits an array into chunks of at most `size`.
 * @template T
 * @param {T[]} arr
 * @param {number} size
 * @returns {T[][]}
 */
function chunkArray(arr, size) {
  if (arr.length <= size) return [arr];
  /** @type {T[][]} */
  const out = [];
  for (let i = 0; i < arr.length; i += size) {
    out.push(arr.slice(i, i + size));
  }
  return out;
}

/**
 * Normalizes `relations` option (`{ a: true, b: { c: true } }` or `['a', 'b.c']`) into a nested map.
 * @param {any} relations
 * @returns {Record<string, any>}
 */
function normalizeRelationsTree(relations) {
  /** @type {Record<string, any>} */
  const empty = Object.create(null);
  if (!relations) return empty;
  if (Array.isArray(relations)) {
    const tree = Object.create(null);
    for (const path of relations) {
      if (!path) continue;
      const parts = String(path).split('.');
      let cur = tree;
      for (let i = 0; i < parts.length; i += 1) {
        const seg = assertSafeKey(parts[i]);
        if (i === parts.length - 1) {
          if (!cur[seg]) cur[seg] = true;
        } else {
          if (!cur[seg] || cur[seg] === true) cur[seg] = Object.create(null);
          cur = cur[seg];
        }
      }
    }
    return tree;
  }
  if (typeof relations === 'object') {
    const tree = Object.create(null);
    for (const key of Object.keys(relations)) {
      assertSafeKey(key);
      const val = relations[key];
      if (!val) continue;
      if (typeof val === 'object') {
        const sub = normalizeRelationsTree(val);
        tree[key] = Object.keys(sub).length > 0 ? sub : true;
      } else {
        tree[key] = true;
      }
    }
    return tree;
  }
  return empty;
}

/**
 * Determines which columns should be included in a SELECT projection.
 * @param {any} entityMeta
 * @param {{ select?: string[] | Record<string, boolean>, addSelect?: string[] }} [options]
 */
function resolveSelectColumns(entityMeta, options = {}) {
  const allCols = entityMeta.getColumns();
  /** @type {any[]} */
  let selected;
  /** @type {Set<string>} */
  const seenProps = new Set();

  if (Array.isArray(options.select) && options.select.length > 0) {
    selected = [];
    for (const name of options.select) {
      assertSafeKey(name);
      const col = entityMeta.getColumn(name);
      if (!col) {
        throw new QueryError(`Unknown select column "${name}" on entity "${entityMeta.name}".`);
      }
      if (!seenProps.has(col.propertyName)) {
        selected.push(col);
        seenProps.add(col.propertyName);
      }
    }
  } else if (options.select && typeof options.select === 'object' && !Array.isArray(options.select)) {
    const entries = Object.entries(options.select);
    if (entries.length === 0) {
      selected = allCols.filter((c) => c.select !== false);
      for (const c of selected) seenProps.add(c.propertyName);
    } else {
      selected = [];
      for (const [name, enabled] of entries) {
        assertSafeKey(name);
        const col = entityMeta.getColumn(name);
        if (!col) {
          throw new QueryError(`Unknown select column "${name}" on entity "${entityMeta.name}".`);
        }
        if (!enabled) continue;
        if (!seenProps.has(col.propertyName)) {
          selected.push(col);
          seenProps.add(col.propertyName);
        }
      }
    }
  } else {
    selected = allCols.filter((c) => c.select !== false);
    for (const c of selected) seenProps.add(c.propertyName);
  }

  if (Array.isArray(options.addSelect) && options.addSelect.length > 0) {
    for (const name of options.addSelect) {
      assertSafeKey(name);
      const col = entityMeta.getColumn(name);
      if (!col) {
        throw new QueryError(`Unknown addSelect column "${name}" on entity "${entityMeta.name}".`);
      }
      if (!seenProps.has(col.propertyName)) {
        selected.push(col);
        seenProps.add(col.propertyName);
      }
    }
  }

  if (selected.length === 0) {
    throw new QueryError(`select option on entity "${entityMeta.name}" must include at least one column.`);
  }

  return selected;
}

/**
 * Builds combined WHERE SQL from user criteria + automatic scopes.
 * @param {any} dataSource
 * @param {any} entityMeta
 * @param {any} userWhere
 * @param {{ withDeleted?: boolean, unscoped?: boolean | string[], requireUserWhere?: boolean, _requireUserWhere?: boolean, _rejectUndefinedWhere?: boolean }} [options]
 * @param {number} [startIndex=1]
 */
function buildScopedWhere(dataSource, entityMeta, userWhere, options = {}, startIndex = 1) {
  const d = dataSource.dialect;
  /** @type {string[]} */
  const parts = [];
  /** @type {unknown[]} */
  const params = [];
  let idx = startIndex;

  const scopeEntries = collectScopeWhereEntries(dataSource.scopes, entityMeta, options);
  for (const sc of scopeEntries) {
    const compiled = compileWhere(sc.condition, entityMeta, d, { startIndex: idx });
    if (!compiled.sql) {
      if (sc.failClosed) {
        throw new ScopeError(
          sc.scopeName,
          `Scope "${sc.scopeName}" failed closed: compiled to empty SQL predicate for entity "${entityMeta.name}".`
        );
      }
      continue;
    }
    parts.push(`(${compiled.sql})`);
    for (const p of compiled.params) params.push(p);
    idx = compiled.nextIndex;
  }

  let hasUserWhere = false;
  if (userWhere !== undefined && userWhere !== null) {
    const compiled = compileWhere(userWhere, entityMeta, d, {
      startIndex: idx,
      rejectUndefined: Boolean(options._rejectUndefinedWhere),
    });
    if (compiled.sql) {
      hasUserWhere = true;
      parts.push(`(${compiled.sql})`);
      for (const p of compiled.params) params.push(p);
      idx = compiled.nextIndex;
    }
  }

  if ((options.requireUserWhere || options._requireUserWhere) && !hasUserWhere) {
    throw new QueryError(
      options._requireUserWhere
        ? `Refusing to execute findOneBy() on "${entityMeta.name}": where condition compiled to an empty WHERE predicate.`
        : `Refusing to execute unfiltered mutation on "${entityMeta.name}": criteria compiled to an empty WHERE predicate.`
    );
  }

  return {
    sql: parts.length > 0 ? `WHERE ${parts.join(' AND ')}` : '',
    params,
    nextIndex: idx,
    hasUserWhere,
  };
}

/**
 * Builds a WHERE object matching all primary key columns of an entity (supports composite PKs).
 * Returns `null` if any PK column value is missing (`undefined` or `null`).
 * @param {any} entityMeta
 * @param {Record<string, any>} obj
 * @returns {Record<string, any> | null}
 */
function buildPkWhere(entityMeta, obj) {
  const pkCols = entityMeta.getPrimaryColumns();
  if (pkCols.length === 0) return null;
  /** @type {Record<string, any>} */
  const where = {};
  for (const pk of pkCols) {
    const val = obj[pk.propertyName];
    if (val === undefined || val === null) {
      return null;
    }
    where[pk.propertyName] = eq(val);
  }
  return where;
}

/**
 * Builds a plain `{ pkProp: val, ... }` summary object for error reporting.
 * @param {any} entityMeta
 * @param {Record<string, any>} obj
 * @returns {Record<string, unknown>}
 */
function buildPkPlain(entityMeta, obj) {
  /** @type {Record<string, unknown>} */
  const out = {};
  for (const pk of entityMeta.getPrimaryColumns()) {
    out[pk.propertyName] = obj[pk.propertyName];
  }
  return out;
}

/**
 * Normalizes criteria (primitive PK, array of PKs, or WhereCondition object) into a WhereCondition.
 * @param {any} entityMeta
 * @param {any} criteria
 */
function normalizeCriteria(entityMeta, criteria) {
  if (criteria === null || criteria === undefined) {
    throw new QueryError(`Criteria is required for "${entityMeta.name}" operation.`);
  }
  const pkCols = entityMeta.getPrimaryColumns();
  if (
    typeof criteria === 'string' ||
    typeof criteria === 'number' ||
    typeof criteria === 'bigint'
  ) {
    if (pkCols.length !== 1) {
      throw new QueryError(
        `Scalar primary key criteria cannot be used on "${entityMeta.name}" with ${pkCols.length} primary key columns; pass a structured criteria object.`
      );
    }
    return { [pkCols[0].propertyName]: eq(criteria) };
  }
  if (Array.isArray(criteria)) {
    const isPrimitiveIdArray =
      criteria.length > 0 &&
      criteria.every((c) => typeof c === 'string' || typeof c === 'number' || typeof c === 'bigint');
    if (isPrimitiveIdArray) {
      if (pkCols.length !== 1) {
        throw new QueryError(
          `Scalar primary key array criteria cannot be used on "${entityMeta.name}" with ${pkCols.length} primary key columns.`
        );
      }
      return { [pkCols[0].propertyName]: inList(criteria) };
    }
    return criteria;
  }
  return criteria;
}

/**
 * EntityManager — central Data Mapper coordinator bound to a DataSource (and optionally a specific transaction connection).
 */
export class EntityManager {
  /**
   * @param {any} dataSource
   * @param {any | null} [boundConnection=null]
   * @param {{ inTransaction?: boolean }} [opts]
   */
  constructor(dataSource, boundConnection = null, opts = {}) {
    this.dataSource = dataSource;
    this._boundConnection = boundConnection;
    this._boundInTransaction = Boolean(boundConnection && opts.inTransaction !== false);
    /** @type {Map<any, Repository<any>>} */
    this._repos = new Map();
    this._disposed = false;
    this._invalidated = false;
    this._savepointDepth = 0;
    /** @type {{ conn: any, manager: EntityManager, savepointDepth: number, _spTail?: Promise<void> } | null} */
    this._txState = this._boundInTransaction
      ? { conn: this._boundConnection, manager: this, savepointDepth: 0 }
      : null;
  }

  /**
   * Invalidates this transaction-bound EntityManager after its transaction completes,
   * preventing use-after-close queries on released pooled connections.
   */
  _invalidate() {
    this._invalidated = true;
    this._boundConnection = null;
    this._boundInTransaction = false;
    this._txState = null;
  }

  get dialect() {
    return this.dataSource.dialect;
  }

  /**
   * Returns a Repository<T> bound to this EntityManager.
   * @template [T=Record<string, any>]
   * @param {any} entity
   * @returns {Repository<T>}
   */
  getRepository(entity) {
    const meta = this.dataSource.getEntityMetadata(entity);
    let repo = this._repos.get(meta);
    if (!repo) {
      repo = new Repository(this, meta);
      this._repos.set(meta, repo);
    }
    return repo;
  }

  /**
   * Executes a SQL string or `sql` tagged template using the bound/ambient transaction connection or pool.
   * @param {string | import('./sql-tag.js').SqlFragment} sqlOrFragment
   * @param {unknown[]} [params]
   * @param {Record<string, unknown>} [opts]
   */
  async query(sqlOrFragment, params = [], opts = {}) {
    if (isSqlFragment(sqlOrFragment)) {
      const compiled = compileSql(sqlOrFragment, this.dialect, 1);
      return this._execQuery(compiled.text, compiled.params, opts);
    }
    return this._execQuery(String(sqlOrFragment), params, opts);
  }

  /**
   * Executes a statement using the bound/ambient transaction connection or pool.
   * @param {string | import('./sql-tag.js').SqlFragment} sqlOrFragment
   * @param {unknown[]} [params]
   * @param {Record<string, unknown>} [opts]
   */
  async execute(sqlOrFragment, params = [], opts = {}) {
    if (isSqlFragment(sqlOrFragment)) {
      const compiled = compileSql(sqlOrFragment, this.dialect, 1);
      return this._execStatement(compiled.text, compiled.params, opts);
    }
    return this._execStatement(String(sqlOrFragment), params, opts);
  }

  /**
   * Internal instrumented query runner routed through DataSource.
   * @param {string} sql
   * @param {unknown[]} params
   * @param {Record<string, unknown>} [opts]
   */
  _execQuery(sql, params, opts = {}) {
    if (this._invalidated) {
      throw new TransactionError('Cannot execute query on a closed transaction EntityManager.');
    }
    return this.dataSource._runQuery(sql, params, {
      ...opts,
      connection: this._boundConnection ?? undefined,
    });
  }

  /**
   * Internal instrumented statement runner routed through DataSource.
   * @param {string} sql
   * @param {unknown[]} params
   * @param {Record<string, unknown>} [opts]
   */
  _execStatement(sql, params, opts = {}) {
    if (this._invalidated) {
      throw new TransactionError('Cannot execute statement on a closed transaction EntityManager.');
    }
    return this.dataSource._runExecute(sql, params, {
      ...opts,
      connection: this._boundConnection ?? undefined,
    });
  }

  /**
   * Runs a callback inside an ambient transaction (or nested SAVEPOINT if already inside one).
   * @template R
   * @param {(manager: EntityManager) => Promise<R>} fn
   * @param {Record<string, unknown>} [opts]
   * @returns {Promise<R>}
   */
  async transaction(fn, opts) {
    if (this._invalidated) {
      throw new TransactionError('Cannot start a transaction on a closed EntityManager.');
    }
    if (this._boundConnection && this._boundInTransaction) {
      const existing = this.dataSource._txStorage.getStore();
      if (existing && existing.conn === this._boundConnection) {
        return this.dataSource._runSavepoint(existing, fn);
      }
      const state =
        this._txState ??
        (this._txState = {
          conn: this._boundConnection,
          manager: this,
          savepointDepth: this._savepointDepth,
        });
      try {
        return await this.dataSource._txStorage.run(state, () =>
          this.dataSource._runSavepoint(state, fn)
        );
      } finally {
        this._savepointDepth = Math.max(this._savepointDepth, state.savepointDepth);
      }
    }
    return this.dataSource.transaction(fn, opts);
  }

  // Convenience delegated entity methods on EntityManager
  create(entity, partial) {
    return this.getRepository(entity).create(partial);
  }
  find(entity, options) {
    return this.getRepository(entity).find(options);
  }
  findOne(entity, options) {
    return this.getRepository(entity).findOne(options);
  }
  findOneBy(entity, where, options) {
    return this.getRepository(entity).findOneBy(where, options);
  }
  findOneOrFail(entity, options) {
    return this.getRepository(entity).findOneOrFail(options);
  }
  findAndCount(entity, options) {
    return this.getRepository(entity).findAndCount(options);
  }
  count(entity, options) {
    return this.getRepository(entity).count(options);
  }
  exists(entity, options) {
    return this.getRepository(entity).exists(options);
  }
  save(entity, data, options) {
    return this.getRepository(entity).save(data, options);
  }
  insert(entity, data, options) {
    return this.getRepository(entity).insert(data, options);
  }
  update(entity, criteria, partial, options) {
    return this.getRepository(entity).update(criteria, partial, options);
  }
  upsert(entity, data, conflictPathsOrOpts, options) {
    return this.getRepository(entity).upsert(data, conflictPathsOrOpts, options);
  }
  delete(entity, criteria, options) {
    return this.getRepository(entity).delete(criteria, options);
  }
  softDelete(entity, criteria, options) {
    return this.getRepository(entity).softDelete(criteria, options);
  }
  restore(entity, criteria, options) {
    return this.getRepository(entity).restore(criteria, options);
  }
  createQueryBuilder(entity, alias) {
    return this.getRepository(entity).createQueryBuilder(alias);
  }

  async [Symbol.asyncDispose]() {
    this._disposed = true;
    this._repos.clear();
  }

  [Symbol.dispose]() {
    this._disposed = true;
    this._repos.clear();
  }
}

/**
 * Strongly-typed Data Mapper Repository<T>.
 * @template [T=Record<string, any>]
 */
export class Repository {
  /**
   * @param {EntityManager} manager
   * @param {any} entityMeta
   */
  constructor(manager, entityMeta) {
    this.manager = manager;
    this.dataSource = manager.dataSource;
    this.metadata = entityMeta;
    this.metadata.ensureRelationsFinalized();
  }

  get dialect() {
    return this.dataSource.dialect;
  }

  /**
   * Creates an in-memory entity object (or class instance) populated with column defaults (does not persist).
   * @param {Partial<T>} [partial]
   * @returns {T}
   */
  create(partial = /** @type {any} */ ({})) {
    const safe = toSafePlainObject(partial);
    const instance = this.metadata.target ? new /** @type {any} */ (this.metadata.target)() : {};
    const now = new Date();
    for (const colDef of this.metadata.getColumns()) {
      if (Object.prototype.hasOwnProperty.call(safe, colDef.propertyName) && safe[colDef.propertyName] !== undefined) {
        instance[colDef.propertyName] = safe[colDef.propertyName];
      } else if (colDef.hasDefault && !colDef.isCreatedAt && !colDef.isUpdatedAt) {
        instance[colDef.propertyName] =
          typeof colDef.defaultValue === 'function'
            ? colDef.defaultValue()
            : cloneColumnDefault(colDef.defaultValue);
      } else if (colDef.isVersion) {
        instance[colDef.propertyName] = 1;
      } else if (colDef.isCreatedAt || colDef.isUpdatedAt) {
        instance[colDef.propertyName] = now;
      }
    }
    // Copy relation properties if supplied
    for (const relName of Object.keys(this.metadata.relations)) {
      if (Object.prototype.hasOwnProperty.call(safe, relName)) {
        instance[relName] = safe[relName];
      }
    }
    return instance;
  }

  /**
   * Creates a fluent QueryBuilder<T> targeting this entity.
   * @param {string} [alias]
   * @returns {QueryBuilder}
   */
  createQueryBuilder(alias) {
    const qb = new QueryBuilder(this.manager, this.metadata, alias);
    // Write builders (`qb.update()`, `qb.delete()`, `qb.insert()`) execute through this repository
    // so scopes, hooks, version and timestamp columns behave exactly as in `repo.update()` etc.
    qb._repository = this;
    return qb;
  }

  /**
   * Finds multiple entities matching the provided FindOptions.
   * @param {Record<string, any>} [options]
   * @returns {Promise<T[]>}
   */
  async find(options = {}) {
    const d = this.dialect;
    const selectCols = resolveSelectColumns(this.metadata, options);
    // If relations are requested, make sure PK and required FK columns are selected internally
    const relTree = normalizeRelationsTree(options.relations);
    const relNames = Object.keys(relTree);
    /** @type {Set<string>} */
    const internalOnlyProps = new Set();

    if (relNames.length > 0) {
      const selectedSet = new Set(selectCols.map((c) => c.propertyName));
      for (const pkCol of this.metadata.getPrimaryColumns()) {
        if (!selectedSet.has(pkCol.propertyName)) {
          selectCols.push(pkCol);
          selectedSet.add(pkCol.propertyName);
          internalOnlyProps.add(pkCol.propertyName);
        }
      }
      for (const relName of relNames) {
        if (!relTree[relName]) continue;
        const rel = this.metadata.resolveRelation(relName);
        if (!rel) {
          throw new QueryError(`Unknown relation "${relName}" on entity "${this.metadata.name}".`);
        }
        if (rel.fkCol && !selectedSet.has(rel.fkCol.propertyName)) {
          selectCols.push(rel.fkCol);
          selectedSet.add(rel.fkCol.propertyName);
          internalOnlyProps.add(rel.fkCol.propertyName);
        }
        if (rel.sourcePk && !selectedSet.has(rel.sourcePk.propertyName)) {
          selectCols.push(rel.sourcePk);
          selectedSet.add(rel.sourcePk.propertyName);
          internalOnlyProps.add(rel.sourcePk.propertyName);
        }
      }
    }

    const selectSql = selectCols.map((c) => d.quoteIdent(c.columnName)).join(', ');
    const whereBuilt = buildScopedWhere(this.dataSource, this.metadata, options.where, options, 1);

    let orderSql = '';
    if (options.order && typeof options.order === 'object') {
      const orderParts = [];
      for (const [key, dirRaw] of Object.entries(options.order)) {
        assertSafeKey(key);
        const colDef = this.metadata.getColumn(key);
        if (!colDef) {
          throw new QueryError(`Unknown order column "${key}" on entity "${this.metadata.name}".`);
        }
        if (typeof dirRaw !== 'string') {
          throw new QueryError(`Invalid order direction for "${key}" on entity "${this.metadata.name}": expected "ASC" or "DESC".`);
        }
        const dir = dirRaw.trim().toUpperCase();
        if (dir !== 'ASC' && dir !== 'DESC') {
          throw new QueryError(`Invalid order direction "${dirRaw}" for "${key}" on entity "${this.metadata.name}": expected "ASC" or "DESC".`);
        }
        orderParts.push(`${d.quoteIdent(colDef.columnName)} ${dir}`);
      }
      if (orderParts.length > 0) {
        orderSql = `ORDER BY ${orderParts.join(', ')}`;
      }
    }

    const limitSql = d.limitOffset(options.take ?? options.limit, options.skip ?? options.offset);
    const tableSql = quoteTableName(d, this.metadata.table, this.metadata.schema);

    const sql = [`SELECT ${selectSql}`, `FROM ${tableSql}`, whereBuilt.sql, orderSql, limitSql]
      .filter(Boolean)
      .join(' ');

    const res = await this.manager._execQuery(sql, whereBuilt.params, {
      entity: this.metadata.name,
      operation: 'find',
    });

    const decodedJsonFields = extractDecodedJsonFields(res.fields);
    const allCols = this.metadata.getColumns();
    const selectedPropSet = new Set(selectCols.map((c) => c.propertyName));
    /** @type {string[]} */
    const unselectedHiddenProps = [];
    for (let i = 0; i < allCols.length; i += 1) {
      const c = allCols[i];
      if (c.select === false && !selectedPropSet.has(c.propertyName)) {
        unselectedHiddenProps.push(c.propertyName);
      }
    }
    const entities = res.rows.map((row) => {
      const ent = hydrateRowWithCols(this.metadata, allCols, row, { decodedJsonFields });
      if (unselectedHiddenProps.length > 0) {
        for (let h = 0; h < unselectedHiddenProps.length; h += 1) {
          delete ent[unselectedHiddenProps[h]];
        }
      }
      return ent;
    });

    if (relNames.length > 0 && entities.length > 0) {
      await this._loadRelationsBatch(entities, relTree, options);
    }

    // Remove any columns that were only fetched internally for relation linking
    if (internalOnlyProps.size > 0) {
      for (const ent of entities) {
        for (const prop of internalOnlyProps) {
          delete ent[prop];
        }
      }
    }

    if (entities.length > 0 && this.dataSource._hasSubscribersFor('afterLoad', this.metadata)) {
      for (const ent of entities) {
        await this.dataSource._emitSubscriber('afterLoad', this.metadata, ent, this.manager);
      }
    }

    return entities;
  }

  /**
   * Explicitly loads relations using batched `WHERE fk IN (...)` queries (zero implicit lazy N+1 promises).
   * @param {any[]} entities
   * @param {Record<string, any>} relTree
   * @param {Record<string, any>} parentOptions
   */
  async _loadRelationsBatch(entities, relTree, parentOptions) {
    if (!entities || entities.length === 0) return;

    const scopeOpts = {
      withDeleted: parentOptions.withDeleted,
      ...pickScopeOpts(parentOptions),
    };

    for (const [relName, subSpec] of Object.entries(relTree)) {
      if (!subSpec) continue;
      assertSafeKey(relName);
      const resolved = this.metadata.resolveRelation(relName);
      if (!resolved) {
        throw new QueryError(`Unknown relation "${relName}" on entity "${this.metadata.name}".`);
      }

      const targetMeta = resolved.targetMeta;
      const targetRepo = this.manager.getRepository(targetMeta);
      const nestedTree = typeof subSpec === 'object' ? subSpec : null;

      if (resolved.kind === 'manyToOne' || (resolved.kind === 'oneToOne' && resolved.isOwning)) {
        const fkProp = resolved.fkCol.propertyName;
        const targetPkProp = resolved.targetPk.propertyName;
        /** @type {Map<string, unknown>} */
        const uniqueFks = new Map();
        for (const e of entities) {
          const v = e[fkProp];
          if (v !== null && v !== undefined) {
            const k = serializePkPart(v);
            if (!uniqueFks.has(k)) uniqueFks.set(k, v);
          }
        }
        const fkValues = Array.from(uniqueFks.values());

        /** @type {Map<string, any>} */
        const byPk = new Map();
        /** @type {any[]} */
        const allLoaded = [];
        /** @type {Set<string>} */
        const internalHiddenTargetProps = new Set();
        if (resolved.targetPk.select === false) {
          internalHiddenTargetProps.add(targetPkProp);
        }
        if (nestedTree) {
          for (const pkCol of targetMeta.getPrimaryColumns()) {
            if (pkCol.select === false) internalHiddenTargetProps.add(pkCol.propertyName);
          }
          for (const nestedRelName of Object.keys(nestedTree)) {
            if (!nestedTree[nestedRelName]) continue;
            const nr = targetMeta.resolveRelation(nestedRelName);
            if (nr?.fkCol?.select === false) internalHiddenTargetProps.add(nr.fkCol.propertyName);
            if (nr?.sourcePk?.select === false) internalHiddenTargetProps.add(nr.sourcePk.propertyName);
          }
        }
        const addSelectProps = internalHiddenTargetProps.size > 0 ? Array.from(internalHiddenTargetProps) : null;

        if (fkValues.length > 0) {
          for (const chunk of chunkArray(fkValues, IN_CHUNK_SIZE)) {
            const rows = await targetRepo.find({
              ...scopeOpts,
              where: { [targetPkProp]: inList(chunk) },
              ...(addSelectProps ? { addSelect: addSelectProps } : {}),
            });
            for (const row of rows) {
              const key = serializePkPart(row[targetPkProp]);
              byPk.set(key, row);
              allLoaded.push(row);
            }
          }
        }

        for (const ent of entities) {
          const fk = ent[fkProp];
          ent[relName] = fk !== null && fk !== undefined ? (byPk.get(serializePkPart(fk)) ?? null) : null;
        }

        if (nestedTree && allLoaded.length > 0) {
          await targetRepo._loadRelationsBatch(allLoaded, nestedTree, parentOptions);
        }

        if (internalHiddenTargetProps.size > 0) {
          for (const targetEnt of allLoaded) {
            for (const prop of internalHiddenTargetProps) {
              delete targetEnt[prop];
            }
          }
        }
      } else if (resolved.kind === 'oneToMany' || (resolved.kind === 'oneToOne' && !resolved.isOwning)) {
        const sourcePkProp = resolved.sourcePk.propertyName;
        const invFkProp = resolved.inverseFkCol.propertyName;
        /** @type {Map<string, unknown>} */
        const uniquePks = new Map();
        for (const e of entities) {
          const v = e[sourcePkProp];
          if (v !== null && v !== undefined) {
            const k = serializePkPart(v);
            if (!uniquePks.has(k)) uniquePks.set(k, v);
          }
        }
        const pkValues = Array.from(uniquePks.values());

        /** @type {Map<string, any[]>} */
        const grouped = new Map();
        /** @type {any[]} */
        const allLoaded = [];
        /** @type {Set<string>} */
        const internalHiddenTargetProps = new Set();
        if (resolved.inverseFkCol.select === false) {
          internalHiddenTargetProps.add(invFkProp);
        }
        if (nestedTree) {
          for (const pkCol of targetMeta.getPrimaryColumns()) {
            if (pkCol.select === false) internalHiddenTargetProps.add(pkCol.propertyName);
          }
          for (const nestedRelName of Object.keys(nestedTree)) {
            if (!nestedTree[nestedRelName]) continue;
            const nr = targetMeta.resolveRelation(nestedRelName);
            if (nr?.fkCol?.select === false) internalHiddenTargetProps.add(nr.fkCol.propertyName);
            if (nr?.sourcePk?.select === false) internalHiddenTargetProps.add(nr.sourcePk.propertyName);
          }
        }
        const addSelectProps = internalHiddenTargetProps.size > 0 ? Array.from(internalHiddenTargetProps) : null;

        if (pkValues.length > 0) {
          for (const chunk of chunkArray(pkValues, IN_CHUNK_SIZE)) {
            const rows = await targetRepo.find({
              ...scopeOpts,
              where: { [invFkProp]: inList(chunk) },
              ...(addSelectProps ? { addSelect: addSelectProps } : {}),
            });
            for (const row of rows) {
              const key = serializePkPart(row[invFkProp]);
              let list = grouped.get(key);
              if (!list) {
                list = [];
                grouped.set(key, list);
              }
              list.push(row);
              allLoaded.push(row);
            }
          }
        }

        for (const ent of entities) {
          const pk = ent[sourcePkProp];
          const matches = pk !== null && pk !== undefined ? (grouped.get(serializePkPart(pk)) ?? []) : [];
          ent[relName] = resolved.kind === 'oneToMany' ? matches : (matches[0] ?? null);
        }

        if (nestedTree && allLoaded.length > 0) {
          await targetRepo._loadRelationsBatch(allLoaded, nestedTree, parentOptions);
        }

        if (internalHiddenTargetProps.size > 0) {
          for (const targetEnt of allLoaded) {
            for (const prop of internalHiddenTargetProps) {
              delete targetEnt[prop];
            }
          }
        }
      } else if (resolved.kind === 'manyToMany') {
        const sourcePkProp = resolved.sourcePk.propertyName;
        /** @type {Map<string, unknown>} */
        const uniquePks = new Map();
        for (const e of entities) {
          const v = e[sourcePkProp];
          if (v !== null && v !== undefined) {
            const k = serializePkPart(v);
            if (!uniquePks.has(k)) uniquePks.set(k, v);
          }
        }
        const pkValues = Array.from(uniquePks.values());

        /** @type {Map<string, any[]>} */
        const grouped = new Map();
        /** @type {any[]} */
        const allLoaded = [];

        /** @type {Set<string>} */
        const internalHiddenTargetProps = new Set();

        if (pkValues.length > 0) {
          const d = this.dialect;
          const targetSelectCols = targetMeta.getColumns().filter((c) => c.select !== false);
          if (nestedTree) {
            const selSet = new Set(targetSelectCols.map((c) => c.propertyName));
            for (const pkCol of targetMeta.getPrimaryColumns()) {
              if (!selSet.has(pkCol.propertyName)) {
                targetSelectCols.push(pkCol);
                selSet.add(pkCol.propertyName);
                internalHiddenTargetProps.add(pkCol.propertyName);
              }
            }
            for (const nestedRelName of Object.keys(nestedTree)) {
              if (!nestedTree[nestedRelName]) continue;
              const nr = targetMeta.resolveRelation(nestedRelName);
              if (nr?.fkCol && !selSet.has(nr.fkCol.propertyName)) {
                targetSelectCols.push(nr.fkCol);
                selSet.add(nr.fkCol.propertyName);
                internalHiddenTargetProps.add(nr.fkCol.propertyName);
              }
              if (nr?.sourcePk && !selSet.has(nr.sourcePk.propertyName)) {
                targetSelectCols.push(nr.sourcePk);
                selSet.add(nr.sourcePk.propertyName);
                internalHiddenTargetProps.add(nr.sourcePk.propertyName);
              }
            }
          }
          const targetColSql = targetSelectCols
            .map((c) => `${d.quoteIdent('t')}.${d.quoteIdent(c.columnName)} AS ${d.quoteIdent(`t__${c.columnName}`)}`)
            .join(', ');

          for (const chunk of chunkArray(pkValues, IN_CHUNK_SIZE)) {
            /** @type {unknown[]} */
            const params = [];
            let idx = 1;
            const phs = chunk.map((v) => {
              params.push(serializeColumnValue(resolved.sourcePk, v, d));
              return d.placeholder(idx++);
            });

            // Apply target entity automatic scopes (softDelete, tenant)
            const scopeEntries = collectScopeWhereEntries(this.dataSource.scopes, targetMeta, scopeOpts);
            /** @type {string[]} */
            const whereParts = [`${d.quoteIdent('jt')}.${d.quoteIdent(resolved.joinColumn)} IN (${phs.join(', ')})`];
            for (const sc of scopeEntries) {
              const compiled = compileWhere(sc.condition, targetMeta, d, { alias: 't', startIndex: idx });
              if (!compiled.sql) {
                if (sc.failClosed) {
                  throw new ScopeError(
                    sc.scopeName,
                    `Scope "${sc.scopeName}" failed closed: compiled to empty SQL predicate for entity "${targetMeta.name}".`
                  );
                }
                continue;
              }
              whereParts.push(`(${compiled.sql})`);
              for (const p of compiled.params) params.push(p);
              idx = compiled.nextIndex;
            }

            const jtTableSql = quoteTableName(d, resolved.joinTableName, resolved.joinTableSchema);
            const targetTableSql = quoteTableName(d, targetMeta.table, targetMeta.schema);
            const sql = [
              `SELECT ${d.quoteIdent('jt')}.${d.quoteIdent(resolved.joinColumn)} AS ${d.quoteIdent('__source_pk')}, ${targetColSql}`,
              `FROM ${jtTableSql} AS ${d.quoteIdent('jt')}`,
              `INNER JOIN ${targetTableSql} AS ${d.quoteIdent('t')}`,
              `ON ${d.quoteIdent('t')}.${d.quoteIdent(resolved.targetPk.columnName)} = ${d.quoteIdent('jt')}.${d.quoteIdent(resolved.inverseJoinColumn)}`,
              `WHERE ${whereParts.join(' AND ')}`,
            ].join(' ');

            const res = await this.manager._execQuery(sql, params, {
              entity: targetMeta.name,
              operation: 'loadRelation.manyToMany',
            });

            const decodedJsonFields = extractDecodedJsonFields(res.fields);
            for (const row of res.rows) {
              const srcKey = serializePkPart(hydrateColumnValue(resolved.sourcePk, row.__source_pk));
              const hydratedTarget = hydrateEntityRow(targetMeta, row, 't__', { decodedJsonFields });
              await this.dataSource._emitSubscriber('afterLoad', targetMeta, hydratedTarget, this.manager);
              let list = grouped.get(srcKey);
              if (!list) {
                list = [];
                grouped.set(srcKey, list);
              }
              list.push(hydratedTarget);
              allLoaded.push(hydratedTarget);
            }
          }
        }

        for (const ent of entities) {
          const pk = ent[sourcePkProp];
          ent[relName] = pk !== null && pk !== undefined ? (grouped.get(serializePkPart(pk)) ?? []) : [];
        }

        if (nestedTree && allLoaded.length > 0) {
          await targetRepo._loadRelationsBatch(allLoaded, nestedTree, parentOptions);
        }

        if (internalHiddenTargetProps.size > 0) {
          for (const targetEnt of allLoaded) {
            for (const prop of internalHiddenTargetProps) {
              delete targetEnt[prop];
            }
          }
        }
      }
    }
  }

  /**
   * Finds the first matching entity or returns `null`.
   * Rejects explicit `undefined` column values in `options.where` so missing filter variables
   * never silently drop the filter and return the first row in the table.
   * @param {Record<string, any>} [options]
   * @returns {Promise<T | null>}
   */
  async findOne(options = {}) {
    const findOpts =
      options.where !== undefined && options.where !== null
        ? { ...options, take: 1, _rejectUndefinedWhere: true }
        : { ...options, take: 1 };
    const items = await this.find(findOpts);
    return items[0] ?? null;
  }

  /**
   * Shorthand for `findOne({ where, ...options })`.
   * Requires a non-empty `where` condition (rejects `undefined`, `null`, `{}`, and `{ col: undefined }`).
   * @param {Record<string, any>} where
   * @param {Record<string, any>} [options]
   * @returns {Promise<T | null>}
   */
  async findOneBy(where, options = {}) {
    if (where === undefined || where === null) {
      throw new QueryError(`findOneBy() on "${this.metadata.name}" requires a non-empty where condition.`);
    }
    return this.findOne({ ...options, where, _requireUserWhere: true, _rejectUndefinedWhere: true });
  }

  /**
   * Finds one entity or throws `EntityNotFoundError`.
   * @param {Record<string, any>} [options]
   * @returns {Promise<T>}
   */
  async findOneOrFail(options = {}) {
    const item = await this.findOne(options);
    if (!item) {
      throw new EntityNotFoundError(this.metadata.name, options.where);
    }
    return item;
  }

  /**
   * Counts matching rows.
   * @param {Record<string, any>} [options]
   * @returns {Promise<number>}
   */
  async count(options = {}) {
    const d = this.dialect;
    const tableSql = quoteTableName(d, this.metadata.table, this.metadata.schema);
    const whereBuilt = buildScopedWhere(this.dataSource, this.metadata, options.where, options, 1);
    const sql = [`SELECT COUNT(*) AS ${d.quoteIdent('cnt')}`, `FROM ${tableSql}`, whereBuilt.sql]
      .filter(Boolean)
      .join(' ');
    const res = await this.manager._execQuery(sql, whereBuilt.params, {
      entity: this.metadata.name,
      operation: 'count',
    });
    return Number(res.rows[0]?.cnt ?? 0);
  }

  /**
   * Returns `[items, totalCount]` in a paginated query.
   * Executes sequentially so single-connection transactions (PG/MySQL wire protocols) never interleave.
   * @param {Record<string, any>} [options]
   * @returns {Promise<[T[], number]>}
   */
  async findAndCount(options = {}) {
    const items = await this.find(options);
    const total = await this.count({
      where: options.where,
      withDeleted: options.withDeleted,
      ...pickScopeOpts(options),
    });
    return [items, total];
  }

  /**
   * Checks whether at least one matching row exists.
   * @param {Record<string, any>} [options]
   * @returns {Promise<boolean>}
   */
  async exists(options = {}) {
    const d = this.dialect;
    const tableSql = quoteTableName(d, this.metadata.table, this.metadata.schema);
    const whereBuilt = buildScopedWhere(this.dataSource, this.metadata, options.where, options, 1);
    const sql = [
      `SELECT 1 AS ${d.quoteIdent('found')}`,
      `FROM ${tableSql}`,
      whereBuilt.sql,
      d.limitOffset(1, 0),
    ]
      .filter(Boolean)
      .join(' ');
    const res = await this.manager._execQuery(sql, whereBuilt.params, {
      entity: this.metadata.name,
      operation: 'exists',
    });
    return res.rows.length > 0;
  }

  /**
   * Persists a single cascaded related entity respecting `cascade: ['insert']` vs `['update']` granularity.
   * @param {Repository<any>} targetRepo
   * @param {Record<string, any>} obj
   * @param {Set<string>} cascadeSet
   * @param {'insert' | 'update'} mode
   * @param {Record<string, any>} options
   */
  async _cascadeRelatedEntity(targetRepo, obj, cascadeSet, mode, options) {
    if (!cascadeSet.has(mode)) {
      return { cascaded: false, entity: obj };
    }
    const canInsert = cascadeSet.has('insert');
    const canUpdate = cascadeSet.has('update');
    if (canInsert && canUpdate) {
      return { cascaded: true, entity: await targetRepo.save(obj, options) };
    }
    const pkWhere = buildPkWhere(targetRepo.metadata, obj);
    if (canInsert && !canUpdate) {
      if (!pkWhere) {
        return { cascaded: true, entity: await targetRepo.insert(obj, options) };
      }
      const alreadyExists = await targetRepo.exists({
        where: pkWhere,
        withDeleted: true,
        ...pickScopeOpts(options),
      });
      if (!alreadyExists) {
        return { cascaded: true, entity: await targetRepo.insert(obj, options) };
      }
      return { cascaded: false, entity: obj };
    }
    if (canUpdate && !canInsert) {
      if (!pkWhere) {
        return { cascaded: false, entity: obj };
      }
      const alreadyExists = await targetRepo.exists({
        where: pkWhere,
        withDeleted: true,
        ...pickScopeOpts(options),
      });
      if (alreadyExists) {
        return { cascaded: true, entity: await targetRepo.save(obj, options) };
      }
      return { cascaded: false, entity: obj };
    }
    return { cascaded: false, entity: obj };
  }

  /**
   * Inserts one or many entities (always performs INSERT).
   * Multi-row arrays use safe parameter-chunked `INSERT INTO ... VALUES (...), (...)` batching.
   * @param {Partial<T> | Array<Partial<T>>} data
   * @param {Record<string, any>} [options]
   */
  async insert(data, options = {}) {
    if (Array.isArray(data)) {
      if (data.length === 0) return [];
      if (data.length === 1) return [await this._insertOne(data[0], options)];
      return this._insertMany(data, options);
    }
    return this._insertOne(data, options);
  }

  /**
   * Internal batched multi-row INSERT implementation with scope hooks, fail-closed scope
   * protection, subscribers, UUIDv7/default generation, parameter-limit chunking, and
   * RETURNING / insertId hydration.
   * @param {Array<Record<string, any>>} items
   * @param {Record<string, any>} options
   */
  async _insertMany(items, options = {}) {
    const relNames = Object.keys(this.metadata.relations);
    const hasRelations = relNames.length > 0;
    if (hasRelations && items.some((item) => this._hasCascadablePayload(item, 'insert'))) {
      const results = [];
      for (const item of items) {
        results.push(await this._insertOne(item, options));
      }
      return results;
    }

    // Resolve and validate active automatic scopes upfront (fail closed before preparing/writing rows)
    const activeScopeEntries = collectScopeWhereEntries(this.dataSource.scopes, this.metadata, options);
    const insertScopeChecks = compileInsertScopeChecks(this.metadata, activeScopeEntries);
    const hasScopeBeforeInsert = hasActiveScopeHook(this.dataSource.scopes, this.metadata, 'beforeInsert', options);
    const hasBeforeInsertSub = this.dataSource._hasSubscribersFor('beforeInsert', this.metadata);
    const hasAfterInsertSub = this.dataSource._hasSubscribersFor('afterInsert', this.metadata);

    const d = this.dialect;
    const tableSql = quoteTableName(d, this.metadata.table, this.metadata.schema);
    const allCols = this.metadata.getColumns();
    const autoIncPk = this.metadata.getPrimaryColumns().find((c) => c.autoIncrement) ?? null;
    const returnColsSql = d.supportsReturning ? buildReturningColsSql(this.metadata, d) : '';
    const now = new Date();

    /** @type {Array<{ relName: string, fkProp: string, fkNullable: boolean, targetPkProp: string }>} */
    const owningRels = [];
    if (hasRelations) {
      for (const relName of relNames) {
        const rel = this.metadata.relations[relName];
        if (rel.kind !== 'manyToOne' && !(rel.kind === 'oneToOne' && rel.isOwning)) continue;
        const resolved = this.metadata.resolveRelation(relName);
        if (resolved?.fkCol && resolved?.targetPk) {
          owningRels.push({
            relName,
            fkProp: resolved.fkCol.propertyName,
            fkNullable: Boolean(resolved.fkCol.nullable),
            targetPkProp: resolved.targetPk.propertyName,
          });
        }
      }
    }

    /** @type {Array<{ payload: Record<string, any>, insertCols: any[], rowParams: unknown[], colSig: string }>} */
    const prepared = new Array(items.length);

    for (let i = 0; i < items.length; i += 1) {
      let payload = toSafePlainObject(items[i]);

      if (owningRels.length > 0) {
        for (let r = 0; r < owningRels.length; r += 1) {
          const relInfo = owningRels[r];
          if (!Object.prototype.hasOwnProperty.call(payload, relInfo.relName)) continue;
          const relVal = payload[relInfo.relName];
          if (relVal === null) {
            if (relInfo.fkNullable && payload[relInfo.fkProp] === undefined) {
              payload[relInfo.fkProp] = null;
            }
          } else if (relVal && typeof relVal === 'object') {
            if (relVal[relInfo.targetPkProp] !== undefined && payload[relInfo.fkProp] === undefined) {
              payload[relInfo.fkProp] = relVal[relInfo.targetPkProp];
            }
          }
        }
      }

      if (hasScopeBeforeInsert) {
        payload = applyScopeMutationHook(this.dataSource.scopes, this.metadata, 'beforeInsert', payload, options);
      }

      for (let ci = 0; ci < allCols.length; ci += 1) {
        const colDef = allCols[ci];
        if (payload[colDef.propertyName] === undefined) {
          if (colDef.autoIncrement) continue;
          const generated = generateColumnDefault(colDef, now);
          if (generated !== undefined) {
            payload[colDef.propertyName] = generated;
          }
        }
      }

      if (hasBeforeInsertSub) {
        await this.dataSource._emitSubscriber('beforeInsert', this.metadata, payload, this.manager);
      }

      if (insertScopeChecks.length > 0) {
        enforceCompiledInsertScopeChecks(this.metadata, payload, insertScopeChecks, d);
      }

      /** @type {any[]} */
      const insertCols = [];
      /** @type {unknown[]} */
      const rowParams = [];
      const useBitmask = allCols.length <= 30;
      let colMask = 0;
      let colSigStr = '';
      for (let ci = 0; ci < allCols.length; ci += 1) {
        const colDef = allCols[ci];
        const val = payload[colDef.propertyName];
        if (val === undefined) {
          if (colDef.autoIncrement) continue;
          if (colDef.nullable) {
            insertCols.push(colDef);
            rowParams.push(null);
            payload[colDef.propertyName] = null;
            if (useBitmask) colMask |= 1 << ci;
            else colSigStr += `${ci},`;
          }
          continue;
        }
        insertCols.push(colDef);
        rowParams.push(serializeColumnValue(colDef, val, d));
        if (useBitmask) colMask |= 1 << ci;
        else colSigStr += `${ci},`;
      }

      prepared[i] = { payload, insertCols, rowParams, colSig: useBitmask ? colMask : colSigStr };
    }

    const maxParams = getMaxBatchParams(d);
    /** @type {any[]} */
    const results = new Array(prepared.length);

    let runStart = 0;
    while (runStart < prepared.length) {
      const first = prepared[runStart];
      let runEnd = runStart + 1;
      while (runEnd < prepared.length && prepared[runEnd].colSig === first.colSig) {
        runEnd += 1;
      }

      const insertCols = first.insertCols;
      if (insertCols.length === 0) {
        const valuesClause = d.name === 'mysql' ? '() VALUES ()' : 'DEFAULT VALUES';
        const sql = d.supportsReturning
          ? `INSERT INTO ${tableSql} ${valuesClause} RETURNING ${returnColsSql}`
          : `INSERT INTO ${tableSql} ${valuesClause}`;
        const hasVisibleCols = allCols.some((c) => c.select !== false);
        for (let idx = runStart; idx < runEnd; idx += 1) {
          const entry = prepared[idx];
          if (d.supportsReturning) {
            const res = await this.manager._execQuery(sql, [], {
              entity: this.metadata.name,
              operation: 'insert',
            });
            results[idx] = res.rows[0]
              ? hydrateRowWithCols(this.metadata, allCols, res.rows[0], {
                  decodedJsonFields: extractDecodedJsonFields(res.fields),
                  omitHidden: hasVisibleCols,
                })
              : stripHiddenColumns(this.metadata, this.create(/** @type {any} */ (entry.payload)));
          } else {
            const res = await this.manager._execStatement(sql, [], {
              entity: this.metadata.name,
              operation: 'insert',
            });
            if (autoIncPk && res.insertId !== undefined && entry.payload[autoIncPk.propertyName] === undefined) {
              entry.payload[autoIncPk.propertyName] = hydrateColumnValue(autoIncPk, res.insertId);
            }
            results[idx] = hydrateRowWithCols(this.metadata, allCols, entry.payload, {
              skipJsonParse: true,
              omitHidden: true,
            });
          }
        }
      } else {
        const colCount = insertCols.length;
        const rowsPerChunk = Math.max(1, Math.floor(maxParams / colCount));
        const colNamesSql = insertCols.map((c) => d.quoteIdent(c.columnName)).join(', ');
        const autoIncOmitted = Boolean(autoIncPk && !insertCols.includes(autoIncPk));

        for (let chunkStart = runStart; chunkStart < runEnd; chunkStart += rowsPerChunk) {
          const chunkEnd = Math.min(chunkStart + rowsPerChunk, runEnd);
          const chunkLen = chunkEnd - chunkStart;
          /** @type {unknown[]} */
          const chunkParams = new Array(chunkLen * colCount);
          let pOffset = 0;
          for (let i = chunkStart; i < chunkEnd; i += 1) {
            const rp = prepared[i].rowParams;
            for (let c = 0; c < colCount; c += 1) {
              chunkParams[pOffset++] = rp[c];
            }
          }

          const { sql: valuesSql } = buildMultiRowPlaceholders(d, chunkLen, colCount, 1);

          if (d.supportsReturning) {
            const sql = `INSERT INTO ${tableSql} (${colNamesSql}) VALUES ${valuesSql} RETURNING ${returnColsSql}`;
            const res = await this.manager._execQuery(sql, chunkParams, {
              entity: this.metadata.name,
              operation: 'insert',
            });
            const decodedJsonFields = extractDecodedJsonFields(res.fields);
            const hasVisibleCols = allCols.some((c) => c.select !== false);
            for (let i = 0; i < chunkLen; i += 1) {
              const entry = prepared[chunkStart + i];
              const retRow = res.rows[i];
              results[chunkStart + i] = retRow
                ? hydrateRowWithCols(this.metadata, allCols, retRow, {
                    decodedJsonFields,
                    omitHidden: hasVisibleCols,
                  })
                : stripHiddenColumns(this.metadata, this.create(/** @type {any} */ (entry.payload)));
            }
          } else {
            const sql = `INSERT INTO ${tableSql} (${colNamesSql}) VALUES ${valuesSql}`;
            const res = await this.manager._execStatement(sql, chunkParams, {
              entity: this.metadata.name,
              operation: 'insert',
            });
            const baseInsertId = res.insertId;
            const hasPositiveInsertId =
              baseInsertId !== undefined &&
              baseInsertId !== null &&
              (typeof baseInsertId === 'bigint' ? baseInsertId > 0n : Number(baseInsertId) > 0);
            for (let i = 0; i < chunkLen; i += 1) {
              const entry = prepared[chunkStart + i];
              if (autoIncOmitted && autoIncPk && entry.payload[autoIncPk.propertyName] === undefined) {
                if (hasPositiveInsertId) {
                  const nextId =
                    typeof baseInsertId === 'bigint' || autoIncPk.kind === 'bigint'
                      ? BigInt(baseInsertId) + BigInt(i)
                      : Number(baseInsertId) + i;
                  entry.payload[autoIncPk.propertyName] = hydrateColumnValue(autoIncPk, nextId);
                } else if (i === 0 && baseInsertId !== undefined) {
                  entry.payload[autoIncPk.propertyName] = hydrateColumnValue(autoIncPk, baseInsertId);
                }
              }
              results[chunkStart + i] = hydrateRowWithCols(this.metadata, allCols, entry.payload, {
                skipJsonParse: true,
                omitHidden: true,
              });
            }
          }
        }
      }

      runStart = runEnd;
    }

    if (hasRelations) {
      for (let i = 0; i < prepared.length; i += 1) {
        const payload = prepared[i].payload;
        const hydrated = results[i];
        for (let r = 0; r < relNames.length; r += 1) {
          const relName = relNames[r];
          if (payload[relName] !== undefined && hydrated[relName] === undefined) {
            hydrated[relName] = payload[relName];
          }
        }
        if (this._hasCascadablePayload(payload, 'insert')) {
          await this._persistCascadedRelations(hydrated, payload, 'insert', options);
        }
      }
    }

    if (hasAfterInsertSub) {
      for (let i = 0; i < results.length; i += 1) {
        await this.dataSource._emitSubscriber('afterInsert', this.metadata, results[i], this.manager);
      }
    }

    return results;
  }

  /**
   * Checks whether `rawInput` contains relation payloads that trigger cascading writes
   * (or ManyToMany join-table sync) so multi-statement writes execute atomically in a transaction/savepoint.
   * @param {Record<string, any>} rawInput
   * @param {'insert' | 'update' | 'save'} mode
   * @returns {boolean}
   */
  _hasCascadablePayload(rawInput, mode) {
    if (!rawInput || typeof rawInput !== 'object') return false;
    for (const [relName, rel] of Object.entries(this.metadata.relations)) {
      if (!Object.prototype.hasOwnProperty.call(rawInput, relName)) continue;
      const val = rawInput[relName];
      if (val === undefined || val === null) continue;
      if (rel.kind === 'manyToMany' && Array.isArray(val)) {
        return true;
      }
      if (!rel.cascade || rel.cascade.size === 0) continue;
      const cascadeMatches =
        mode === 'save'
          ? rel.cascade.has('insert') || rel.cascade.has('update')
          : rel.cascade.has(mode);
      if (!cascadeMatches) continue;
      if (rel.kind === 'oneToMany' && Array.isArray(val) && val.length > 0) {
        return true;
      }
      if ((rel.kind === 'manyToOne' || rel.kind === 'oneToOne') && typeof val === 'object') {
        return true;
      }
    }
    return false;
  }

  /**
   * Internal single-row INSERT implementation with scope hooks, subscribers, UUIDv7/default generation,
   * and RETURNING / insertId hydration.
   * @param {Record<string, any>} rawInput
   * @param {Record<string, any>} options
   */
  async _insertOne(rawInput, options = {}) {
    if (!options._inCascadeTx && this._hasCascadablePayload(rawInput, 'insert')) {
      return this.manager.transaction((txMgr) =>
        txMgr.getRepository(this.metadata)._insertOne(rawInput, { ...options, _inCascadeTx: true })
      );
    }

    // Resolve and validate active automatic scopes upfront (fail closed before any cascaded writes)
    const activeScopeEntries = collectScopeWhereEntries(this.dataSource.scopes, this.metadata, options);

    const d = this.dialect;
    const tableSql = quoteTableName(d, this.metadata.table, this.metadata.schema);
    const now = new Date();
    let payload = toSafePlainObject(rawInput);

    // Handle owning relation objects (manyToOne / owning oneToOne)
    for (const [relName, rel] of Object.entries(this.metadata.relations)) {
      if (rel.kind !== 'manyToOne' && !(rel.kind === 'oneToOne' && rel.isOwning)) continue;
      if (!Object.prototype.hasOwnProperty.call(payload, relName)) continue;
      const relVal = payload[relName];
      if (relVal === null) {
        const resolved = this.metadata.resolveRelation(relName);
        if (resolved?.fkCol?.nullable && payload[resolved.fkCol.propertyName] === undefined) {
          payload[resolved.fkCol.propertyName] = null;
        }
      } else if (relVal && typeof relVal === 'object') {
        const resolved = this.metadata.resolveRelation(relName);
        const relObj = relVal;
        const targetPkProp = resolved.targetPk.propertyName;
        const targetRepo = this.manager.getRepository(resolved.targetMeta);
        const { cascaded, entity: savedTarget } = await this._cascadeRelatedEntity(
          targetRepo,
          relObj,
          rel.cascade,
          'insert',
          options
        );
        if (cascaded) {
          payload[resolved.fkCol.propertyName] = savedTarget[targetPkProp];
          payload[relName] = savedTarget;
        } else if (relObj[targetPkProp] !== undefined && payload[resolved.fkCol.propertyName] === undefined) {
          payload[resolved.fkCol.propertyName] = relObj[targetPkProp];
        }
      }
    }

    // Apply automatic scope `beforeInsert` hooks (e.g., tenantId injection)
    payload = applyScopeMutationHook(this.dataSource.scopes, this.metadata, 'beforeInsert', payload, options);

    // Populate defaults, timestamps, generated UUIDv7/UUIDv4, and initial version
    for (const colDef of this.metadata.getColumns()) {
      const val = payload[colDef.propertyName];
      if (val === undefined) {
        if (colDef.autoIncrement) {
          continue;
        }
        const generated = generateColumnDefault(colDef, now);
        if (generated !== undefined) {
          payload[colDef.propertyName] = generated;
        }
      }
    }

    // Emit beforeInsert subscribers (subscribers may mutate payload!)
    await this.dataSource._emitSubscriber('beforeInsert', this.metadata, payload, this.manager);

    // Enforce active scope equality constraints against the final payload (after hooks, defaults, and subscribers)
    enforceInsertScopeProtection(this.dataSource, this.metadata, payload, activeScopeEntries);

    // Build INSERT statement
    /** @type {any[]} */
    const insertCols = [];
    /** @type {unknown[]} */
    const params = [];

    for (const colDef of this.metadata.getColumns()) {
      const val = payload[colDef.propertyName];
      if (val === undefined) {
        if (colDef.autoIncrement) continue;
        if (colDef.nullable) {
          insertCols.push(colDef);
          params.push(null);
          payload[colDef.propertyName] = null;
        }
        continue;
      }
      insertCols.push(colDef);
      params.push(serializeColumnValue(colDef, val, d));
    }

    const colNamesSql = insertCols.map((c) => d.quoteIdent(c.columnName)).join(', ');
    const placeholdersSql = insertCols.map((_, i) => d.placeholder(i + 1)).join(', ');
    const valuesClause =
      insertCols.length === 0
        ? d.name === 'mysql'
          ? '() VALUES ()'
          : 'DEFAULT VALUES'
        : `(${colNamesSql}) VALUES (${placeholdersSql})`;
    const returnColsSql = buildReturningColsSql(this.metadata, d);

    let hydrated;
    if (d.supportsReturning) {
      const sql = `INSERT INTO ${tableSql} ${valuesClause} RETURNING ${returnColsSql}`;
      const res = await this.manager._execQuery(sql, params, {
        entity: this.metadata.name,
        operation: 'insert',
      });
      const allCols = this.metadata.getColumns();
      const hasVisibleCols = allCols.some((c) => c.select !== false);
      hydrated = res.rows[0]
        ? hydrateRowWithCols(this.metadata, allCols, res.rows[0], {
            decodedJsonFields: extractDecodedJsonFields(res.fields),
            omitHidden: hasVisibleCols,
          })
        : stripHiddenColumns(this.metadata, this.create(/** @type {any} */ (payload)));
    } else {
      const sql = `INSERT INTO ${tableSql} ${valuesClause}`;
      const res = await this.manager._execStatement(sql, params, {
        entity: this.metadata.name,
        operation: 'insert',
      });
      const autoIncPk = this.metadata.getPrimaryColumns().find((c) => c.autoIncrement);
      if (autoIncPk && res.insertId !== undefined && payload[autoIncPk.propertyName] === undefined) {
        payload[autoIncPk.propertyName] = hydrateColumnValue(autoIncPk, res.insertId);
      }
      hydrated = stripHiddenColumns(
        this.metadata,
        hydrateEntityRow(this.metadata, payload, '', { skipJsonParse: true })
      );
    }

    // Preserve attached owning relation objects
    for (const relName of Object.keys(this.metadata.relations)) {
      if (payload[relName] !== undefined && hydrated[relName] === undefined) {
        hydrated[relName] = payload[relName];
      }
    }

    // Handle cascaded children (oneToMany / inverse oneToOne / manyToMany)
    await this._persistCascadedRelations(hydrated, payload, 'insert', options);

    await this.dataSource._emitSubscriber('afterInsert', this.metadata, hydrated, this.manager);
    return hydrated;
  }

  /**
   * Saves one or many entities (inserts if new, updates if existing, enforces optimistic locking and cascades).
   * @param {Partial<T> | Array<Partial<T>>} data
   * @param {Record<string, any>} [options]
   */
  async save(data, options = {}) {
    if (Array.isArray(data)) {
      const results = [];
      for (const item of data) {
        results.push(await this._saveOne(item, options));
      }
      return results;
    }
    return this._saveOne(data, options);
  }

  /**
   * Internal single-entity save (insert or update with optimistic lock + cascade).
   * @param {Record<string, any>} rawInput
   * @param {Record<string, any>} options
   */
  async _saveOne(rawInput, options = {}) {
    if (!options._inCascadeTx && this._hasCascadablePayload(rawInput, 'save')) {
      return this.manager.transaction((txMgr) =>
        txMgr.getRepository(this.metadata)._saveOne(rawInput, { ...options, _inCascadeTx: true })
      );
    }

    const pkCols = this.metadata.getPrimaryColumns();
    if (pkCols.length === 0) {
      return this._insertOne(rawInput, options);
    }
    const pkWhere = buildPkWhere(this.metadata, rawInput);
    if (!pkWhere) {
      return this._insertOne(rawInput, options);
    }
    const pkCriteriaPlain = buildPkPlain(this.metadata, rawInput);

    // Check if row with this PK (single or composite) already exists
    const d = this.dialect;
    const tableSql = quoteTableName(d, this.metadata.table, this.metadata.schema);
    const versionCol = this.metadata.getVersionColumn();
    const deletedAtCol = this.metadata.getDeletedAtColumn();
    const checkColNames = pkCols.map((c) => d.quoteIdent(c.columnName));
    if (versionCol) checkColNames.push(d.quoteIdent(versionCol.columnName));
    if (deletedAtCol) checkColNames.push(d.quoteIdent(deletedAtCol.columnName));
    const whereBuilt = buildScopedWhere(
      this.dataSource,
      this.metadata,
      pkWhere,
      { withDeleted: true, ...pickScopeOpts(options) },
      1
    );
    const checkSql = `SELECT ${checkColNames.join(', ')} FROM ${tableSql} ${whereBuilt.sql}`;
    const existingRes = await this.manager._execQuery(checkSql, whereBuilt.params, {
      entity: this.metadata.name,
      operation: 'save.existsCheck',
    });

    if (existingRes.rows.length === 0) {
      return this._insertOne(rawInput, options);
    }

    const existingRow = existingRes.rows[0];
    if (deletedAtCol && existingRow[deletedAtCol.columnName] != null && !options.withDeleted) {
      throw new EntityNotFoundError(this.metadata.name, pkCriteriaPlain);
    }
    let payload = toSafePlainObject(rawInput);

    // Handle owning relation objects (and explicit null unlinking) on update
    for (const [relName, rel] of Object.entries(this.metadata.relations)) {
      if (rel.kind !== 'manyToOne' && !(rel.kind === 'oneToOne' && rel.isOwning)) continue;
      if (!Object.prototype.hasOwnProperty.call(payload, relName)) continue;
      const relVal = payload[relName];
      if (relVal === null) {
        const resolved = this.metadata.resolveRelation(relName);
        if (resolved?.fkCol?.nullable) {
          payload[resolved.fkCol.propertyName] = null;
        }
      } else if (relVal && typeof relVal === 'object') {
        const resolved = this.metadata.resolveRelation(relName);
        const relObj = relVal;
        const targetPkProp = resolved.targetPk.propertyName;
        const targetRepo = this.manager.getRepository(resolved.targetMeta);
        const { cascaded, entity: savedTarget } = await this._cascadeRelatedEntity(
          targetRepo,
          relObj,
          rel.cascade,
          'update',
          options
        );
        if (cascaded) {
          payload[resolved.fkCol.propertyName] = savedTarget[targetPkProp];
          payload[relName] = savedTarget;
        } else if (relObj[targetPkProp] !== undefined) {
          payload[resolved.fkCol.propertyName] = relObj[targetPkProp];
        }
      }
    }

    payload = applyScopeMutationHook(this.dataSource.scopes, this.metadata, 'beforeUpdate', payload, options);
    const scopeProtectedCols = enforceUpdateScopeProtection(this.dataSource, this.metadata, payload, options);

    const now = new Date();
    const updatedAtCol = this.metadata.getUpdatedAtColumn();
    if (updatedAtCol) {
      payload[updatedAtCol.propertyName] = now;
    }

    // Optimistic locking check
    /** @type {number | null} */
    let expectedVersion = null;
    if (versionCol) {
      const providedVer = payload[versionCol.propertyName];
      const dbVer = Number(existingRow[versionCol.columnName]);
      expectedVersion = providedVer !== undefined && providedVer !== null ? Number(providedVer) : dbVer;
      if (!Number.isFinite(expectedVersion)) {
        throw new QueryError(
          `Invalid version value for optimistic locking on "${this.metadata.name}": expected a finite number.`
        );
      }
      payload[versionCol.propertyName] = expectedVersion + 1;
    }

    await this.dataSource._emitSubscriber('beforeUpdate', this.metadata, payload, this.manager);

    // Build SET clauses (skip PK and createdAt)
    /** @type {string[]} */
    const setParts = [];
    /** @type {unknown[]} */
    const params = [];
    let idx = 1;

    for (const colDef of this.metadata.getColumns()) {
      if (colDef.primary || colDef.isCreatedAt || scopeProtectedCols.has(colDef.columnName)) continue;
      if (!Object.prototype.hasOwnProperty.call(payload, colDef.propertyName)) continue;
      const val = payload[colDef.propertyName];
      if (val === undefined) continue;
      setParts.push(`${d.quoteIdent(colDef.columnName)} = ${d.placeholder(idx++)}`);
      params.push(serializeColumnValue(colDef, val, d));
    }

    if (setParts.length === 0) {
      // Nothing to update on parent table; still handle cascade relations and emit afterUpdate
      const current = await this.findOne({
        where: pkWhere,
        withDeleted: options.withDeleted,
        ...pickScopeOpts(options),
      });
      if (!current) {
        throw new EntityNotFoundError(this.metadata.name, pkCriteriaPlain);
      }
      await this._persistCascadedRelations(current, payload, 'update', options);
      await this.dataSource._emitSubscriber('afterUpdate', this.metadata, current, this.manager);
      return current;
    }

    /** @type {Record<string, any>} */
    const updateWhereObj = { ...pkWhere };
    if (versionCol && expectedVersion !== null) {
      updateWhereObj[versionCol.propertyName] = eq(expectedVersion);
    }
    const updWhere = buildScopedWhere(this.dataSource, this.metadata, updateWhereObj, options, idx);
    for (const p of updWhere.params) params.push(p);

    const returnColsSql = buildReturningColsSql(this.metadata, d);

    let hydrated = null;
    let affected = 0;

    if (d.supportsReturning) {
      const sql = `UPDATE ${tableSql} SET ${setParts.join(', ')} ${updWhere.sql} RETURNING ${returnColsSql}`;
      const res = await this.manager._execQuery(sql, params, {
        entity: this.metadata.name,
        operation: 'update',
      });
      affected = res.rows.length;
      if (res.rows[0]) {
        const allCols = this.metadata.getColumns();
        const hasVisibleCols = allCols.some((c) => c.select !== false);
        hydrated = hydrateRowWithCols(this.metadata, allCols, res.rows[0], {
          decodedJsonFields: extractDecodedJsonFields(res.fields),
          omitHidden: hasVisibleCols,
        });
      }
    } else {
      const sql = `UPDATE ${tableSql} SET ${setParts.join(', ')} ${updWhere.sql}`;
      const res = await this.manager._execStatement(sql, params, {
        entity: this.metadata.name,
        operation: 'update',
      });
      affected = res.rowCount;
      if (affected > 0) {
        hydrated = await this.findOne({
          where: pkWhere,
          withDeleted: options.withDeleted,
          ...pickScopeOpts(options),
        });
      }
    }

    if (affected === 0) {
      // Re-query current row to distinguish concurrent optimistic-lock mismatch, deletion, or MySQL no-op UPDATE
      const recheckWhere = buildScopedWhere(
        this.dataSource,
        this.metadata,
        pkWhere,
        { withDeleted: true, ...pickScopeOpts(options) },
        1
      );
      const recheckSql = `SELECT ${checkColNames.join(', ')} FROM ${tableSql} ${recheckWhere.sql}`;
      const recheckRes = await this.manager._execQuery(recheckSql, recheckWhere.params, {
        entity: this.metadata.name,
        operation: 'save.recheck',
      });
      const currentRow = recheckRes.rows[0];
      if (!currentRow || (deletedAtCol && currentRow[deletedAtCol.columnName] != null && !options.withDeleted)) {
        throw new EntityNotFoundError(this.metadata.name, pkCriteriaPlain);
      }
      if (versionCol && expectedVersion !== null) {
        const actualVer = Number(currentRow[versionCol.columnName]);
        if (actualVer !== expectedVersion) {
          throw new OptimisticLockError(this.metadata.name, expectedVersion, actualVer);
        }
      }
      if (!d.supportsReturning) {
        // MySQL returns affectedRows = 0 when all updated columns already matched the stored values
        hydrated = await this.findOne({
          where: pkWhere,
          withDeleted: options.withDeleted,
          ...pickScopeOpts(options),
        });
      } else {
        if (versionCol && expectedVersion !== null) {
          const actualVer = Number(currentRow[versionCol.columnName]);
          throw new OptimisticLockError(this.metadata.name, expectedVersion, actualVer);
        }
        throw new EntityNotFoundError(this.metadata.name, pkCriteriaPlain);
      }
    }

    if (!hydrated) {
      throw new EntityNotFoundError(this.metadata.name, pkCriteriaPlain);
    }

    for (const relName of Object.keys(this.metadata.relations)) {
      if (payload[relName] !== undefined && hydrated[relName] === undefined) {
        hydrated[relName] = payload[relName];
      }
    }

    await this._persistCascadedRelations(hydrated, payload, 'update', options);
    await this.dataSource._emitSubscriber('afterUpdate', this.metadata, hydrated, this.manager);
    return hydrated;
  }

  /**
   * Persists cascaded `oneToMany`, inverse `oneToOne`, and `manyToMany` relations.
   * @param {any} parentEntity
   * @param {Record<string, any>} payload
   * @param {'insert' | 'update'} mode
   * @param {Record<string, any>} options
   */
  async _persistCascadedRelations(parentEntity, payload, mode, options) {
    const pkCols = this.metadata.getPrimaryColumns();
    if (pkCols.length === 0) return;

    for (const [relName, rel] of Object.entries(this.metadata.relations)) {
      if (!Object.prototype.hasOwnProperty.call(payload, relName)) continue;
      const relVal = payload[relName];
      if (relVal === undefined || relVal === null) continue;

      if (rel.kind === 'oneToMany' && Array.isArray(relVal)) {
        if (!rel.cascade.has(mode)) {
          continue;
        }
        const resolved = this.metadata.resolveRelation(relName);
        const parentKeyVal = parentEntity[resolved.sourcePk.propertyName];
        if (parentKeyVal === undefined || parentKeyVal === null) continue;
        const childRepo = this.manager.getRepository(resolved.targetMeta);
        const invFkProp = resolved.inverseFkCol.propertyName;
        const savedChildren = [];
        for (const child of relVal) {
          const childCopy = { ...child, [invFkProp]: parentKeyVal };
          const { entity: savedChild } = await this._cascadeRelatedEntity(
            childRepo,
            childCopy,
            rel.cascade,
            mode,
            options
          );
          savedChildren.push(savedChild);
        }
        parentEntity[relName] = savedChildren;
      } else if (rel.kind === 'oneToOne' && !rel.isOwning && typeof relVal === 'object') {
        if (!rel.cascade.has(mode)) {
          continue;
        }
        const resolved = this.metadata.resolveRelation(relName);
        const parentKeyVal = parentEntity[resolved.sourcePk.propertyName];
        if (parentKeyVal === undefined || parentKeyVal === null) continue;
        const childRepo = this.manager.getRepository(resolved.targetMeta);
        const invFkProp = resolved.inverseFkCol.propertyName;
        const { entity: savedChild } = await this._cascadeRelatedEntity(
          childRepo,
          { ...relVal, [invFkProp]: parentKeyVal },
          rel.cascade,
          mode,
          options
        );
        parentEntity[relName] = savedChild;
      } else if (rel.kind === 'manyToMany' && Array.isArray(relVal)) {
        const resolved = this.metadata.resolveRelation(relName);
        const parentKeyVal = parentEntity[resolved.sourcePk.propertyName];
        if (parentKeyVal === undefined || parentKeyVal === null) continue;
        const targetRepo = this.manager.getRepository(resolved.targetMeta);
        const targetPkProp = resolved.targetPk.propertyName;
        const savedTargets = [];

        for (const item of relVal) {
          if (item && typeof item === 'object') {
            const { entity: savedTarget } = await this._cascadeRelatedEntity(
              targetRepo,
              item,
              rel.cascade,
              mode,
              options
            );
            savedTargets.push(savedTarget);
          }
        }

        // Atomically sync join table rows for this parentPk (DELETE + INSERT inside transaction/savepoint)
        const d = this.dialect;
        const jtTableSql = quoteTableName(d, resolved.joinTableName, resolved.joinTableSchema);
        const serializedParentPk = serializeColumnValue(resolved.sourcePk, parentKeyVal, d);

        /** @param {EntityManager} mgr */
        const syncJoinRows = async (mgr) => {
          await mgr._execStatement(
            `DELETE FROM ${jtTableSql} WHERE ${d.quoteIdent(resolved.joinColumn)} = ${d.placeholder(1)}`,
            [serializedParentPk],
            { entity: this.metadata.name, operation: 'manyToMany.clear' }
          );

          /** @type {Set<string>} */
          const seenTargetPks = new Set();
          for (const targetObj of savedTargets) {
            const tPk = targetObj[targetPkProp];
            if (tPk === undefined || tPk === null) continue;
            const tPkKey = serializePkPart(tPk);
            if (seenTargetPks.has(tPkKey)) continue;
            seenTargetPks.add(tPkKey);
            await mgr._execStatement(
              `INSERT INTO ${jtTableSql} (${d.quoteIdent(resolved.joinColumn)}, ${d.quoteIdent(resolved.inverseJoinColumn)}) VALUES (${d.placeholder(1)}, ${d.placeholder(2)})`,
              [serializedParentPk, serializeColumnValue(resolved.targetPk, tPk, d)],
              { entity: this.metadata.name, operation: 'manyToMany.link' }
            );
          }
        };

        await this.manager.transaction(async (txMgr) => {
          await syncJoinRows(txMgr);
        });

        parentEntity[relName] = savedTargets;
      }
    }
  }

  /**
   * Updates rows matching `criteria` (PK value, PK array, or WhereCondition) with `partial` values.
   * Respects scopes, updates `updatedAt`, and enforces optimistic locking on `version` columns.
   * @param {any} criteria
   * @param {Partial<T>} partial
   * @param {Record<string, any>} [options]
   * @returns {Promise<{ affected: number }>}
   */
  async update(criteria, partial, options = {}) {
    if (Array.isArray(criteria) && criteria.length === 0) {
      return { affected: 0 };
    }
    const d = this.dialect;
    const tableSql = quoteTableName(d, this.metadata.table, this.metadata.schema);
    let payload = toSafePlainObject(partial);
    const whereObj = normalizeCriteria(this.metadata, criteria);

    const versionCol = this.metadata.getVersionColumn();
    /** @type {number | null} */
    let expectedVersion = null;
    let criteriaHasVersion = false;
    const isPlainWhereObj =
      Boolean(whereObj) &&
      typeof whereObj === 'object' &&
      !Array.isArray(whereObj) &&
      !isLogicalOperator(whereObj) &&
      !isSqlFragment(whereObj);

    if (versionCol && isPlainWhereObj && whereObj[versionCol.propertyName] !== undefined) {
      const wv = whereObj[versionCol.propertyName];
      if (isFilterOperator(wv)) {
        if (wv.op === 'eq') {
          if (
            wv.value === null ||
            wv.value === undefined ||
            typeof wv.value === 'boolean' ||
            (typeof wv.value !== 'number' && typeof wv.value !== 'string') ||
            wv.value === '' ||
            !Number.isFinite(Number(wv.value))
          ) {
            throw new QueryError(
              `Invalid version value for optimistic locking on "${this.metadata.name}": expected a finite number.`
            );
          }
          expectedVersion = Number(wv.value);
          criteriaHasVersion = true;
        }
        // Non-equality operators (e.g. gte, lt, inList) leave expectedVersion = null -> atomic `version = version + 1`
      } else {
        if (
          wv === null ||
          typeof wv === 'boolean' ||
          (typeof wv !== 'number' && typeof wv !== 'string') ||
          wv === '' ||
          !Number.isFinite(Number(wv))
        ) {
          throw new QueryError(
            `Invalid version value for optimistic locking on "${this.metadata.name}": expected a finite number.`
          );
        }
        expectedVersion = Number(wv);
        criteriaHasVersion = true;
      }
    }

    // Reject undefined criteria keys and empty user WHERE predicates before invoking subscribers or executing UPDATE
    const precheck = compileWhere(whereObj, this.metadata, d, { startIndex: 1, rejectUndefined: true });
    if (!options.allowEmptyCriteria && !precheck.sql) {
      throw new QueryError(
        `Refusing to execute unfiltered update() on "${this.metadata.name}": criteria compiled to an empty WHERE predicate.`
      );
    }

    payload = applyScopeMutationHook(this.dataSource.scopes, this.metadata, 'beforeUpdate', payload, options);
    const scopeProtectedCols = enforceUpdateScopeProtection(this.dataSource, this.metadata, payload, options);

    const updatedAtCol = this.metadata.getUpdatedAtColumn();
    if (updatedAtCol && payload[updatedAtCol.propertyName] === undefined) {
      payload[updatedAtCol.propertyName] = new Date();
    }

    if (versionCol && !criteriaHasVersion && payload[versionCol.propertyName] !== undefined) {
      const pv = payload[versionCol.propertyName];
      if (
        pv === null ||
        typeof pv === 'boolean' ||
        (typeof pv !== 'number' && typeof pv !== 'string') ||
        pv === '' ||
        !Number.isFinite(Number(pv))
      ) {
        throw new QueryError(
          `Invalid version value in update() payload on "${this.metadata.name}": expected a finite number.`
        );
      }
      expectedVersion = Number(pv);
    }

    await this.dataSource._emitSubscriber('beforeUpdate', this.metadata, payload, this.manager, whereObj);

    /** @type {string[]} */
    const setParts = [];
    /** @type {unknown[]} */
    const params = [];
    let idx = 1;

    for (const colDef of this.metadata.getColumns()) {
      if (colDef.primary || colDef.isCreatedAt || scopeProtectedCols.has(colDef.columnName)) continue;
      if (colDef.isVersion) {
        if (expectedVersion !== null) {
          setParts.push(`${d.quoteIdent(colDef.columnName)} = ${d.placeholder(idx++)}`);
          params.push(expectedVersion + 1);
        } else {
          setParts.push(`${d.quoteIdent(colDef.columnName)} = ${d.quoteIdent(colDef.columnName)} + 1`);
        }
        continue;
      }
      if (!Object.prototype.hasOwnProperty.call(payload, colDef.propertyName)) continue;
      const val = payload[colDef.propertyName];
      if (val === undefined) continue;
      setParts.push(`${d.quoteIdent(colDef.columnName)} = ${d.placeholder(idx++)}`);
      params.push(serializeColumnValue(colDef, val, d));
    }

    if (setParts.length === 0) {
      return { affected: 0 };
    }

    let finalWhere = whereObj;
    if (versionCol && expectedVersion !== null && !criteriaHasVersion) {
      finalWhere = and(whereObj, { [versionCol.propertyName]: eq(expectedVersion) });
    }

    const whereBuilt = buildScopedWhere(
      this.dataSource,
      this.metadata,
      finalWhere,
      { ...options, requireUserWhere: !options.allowEmptyCriteria, _rejectUndefinedWhere: true },
      idx
    );
    for (const p of whereBuilt.params) params.push(p);

    const sql = `UPDATE ${tableSql} SET ${setParts.join(', ')} ${whereBuilt.sql}`;
    const res = await this.manager._execStatement(sql, params, {
      entity: this.metadata.name,
      operation: 'update',
    });

    if (res.rowCount === 0 && versionCol && expectedVersion !== null) {
      // Check if record exists without the version filter to confirm optimistic lock collision
      let checkWhere = whereObj;
      let canRecheck = true;
      if (criteriaHasVersion && isPlainWhereObj) {
        const withoutVersion = { ...whereObj };
        delete withoutVersion[versionCol.propertyName];
        if (!Object.keys(withoutVersion).some((k) => withoutVersion[k] !== undefined)) {
          canRecheck = false;
        } else {
          checkWhere = withoutVersion;
        }
      }
      if (canRecheck) {
        const existing = await this.findOne({
          where: checkWhere,
          withDeleted: options.withDeleted,
          ...pickScopeOpts(options),
        });
        if (existing) {
          throw new OptimisticLockError(
            this.metadata.name,
            expectedVersion,
            Number(existing[versionCol.propertyName])
          );
        }
      }
    }

    if (res.rowCount > 0) {
      await this.dataSource._emitSubscriber('afterUpdate', this.metadata, payload, this.manager, whereObj);
    }
    return { affected: res.rowCount };
  }

  /**
   * Batch-fetches rows matching a list of prepared upsert entries by their non-null conflict keys,
   * applying active scopes and protecting hidden (`select: false`) columns from leaking.
   * Returns both exact canonical key lookup (`byKey`) and an optional unambiguous case-insensitive
   * text lookup (`byCiKey`) for CI collations (MySQL `utf8mb4_0900_ai_ci`, SQLite `COLLATE NOCASE`).
   * @param {Array<{ payload: Record<string, any>, conflictKey: string | null }>} entries
   * @param {any[]} conflictColDefs
   * @param {Record<string, any>} options
   * @param {string[]} [extraSelectProps]
   * @returns {Promise<{ rows: any[], byKey: Map<string, any>, byCiKey: Map<string, any> | null }>}
   */
  async _fetchRowsByConflictKeys(entries, conflictColDefs, options, extraSelectProps = []) {
    const hasTextConflictCol = conflictColDefs.some((c) => isTextLikeConflictCol(c));
    /** @type {any[]} */
    const collectedRows = [];
    /** @type {Map<string, any>} */
    const byKey = new Map();
    /** @type {Map<string, any> | null} */
    const byCiKey = hasTextConflictCol ? new Map() : null;
    if (entries.length === 0) return { rows: collectedRows, byKey, byCiKey };

    const d = this.dialect;
    const maxParams = getMaxBatchParams(d);
    const scopeOpts = {
      withDeleted: options.withDeleted,
      ...pickScopeOpts(options),
    };
    const hiddenProps = new Set(extraSelectProps);
    for (const c of conflictColDefs) {
      if (c.select === false) hiddenProps.add(c.propertyName);
    }
    const addSelectList = hiddenProps.size > 0 ? Array.from(hiddenProps) : undefined;

    /** @param {any[]} rows */
    const collectRows = (rows) => {
      for (let i = 0; i < rows.length; i += 1) {
        const row = rows[i];
        const key = computeRowConflictKey(conflictColDefs, row, d);
        if (key !== null && !byKey.has(key)) {
          collectedRows.push(row);
          byKey.set(key, row);
          if (byCiKey) {
            const ciKey = computeRowConflictKey(conflictColDefs, row, d, true);
            if (ciKey !== null) {
              byCiKey.set(ciKey, byCiKey.has(ciKey) ? AMBIGUOUS_CI_KEY : row);
            }
          }
        }
      }
    };

    if (conflictColDefs.length === 1) {
      const colDef = conflictColDefs[0];
      const prop = colDef.propertyName;
      const vals = entries.map((e) => e.payload[prop]);
      const inLimit = Math.min(Math.max(1, maxParams - 64), 1000);
      for (const chunkVals of chunkArray(vals, inLimit)) {
        const rows = await this.find({
          ...scopeOpts,
          where: { [prop]: inList(chunkVals) },
          ...(addSelectList ? { addSelect: addSelectList } : {}),
        });
        collectRows(rows);
      }
      return { rows: collectedRows, byKey, byCiKey };
    }

    // Composite conflict keys: check if at most one column varies across the chunk
    // (common for tenant-scoped composite keys like ['tenantId', 'sku']), allowing an indexed IN query.
    /** @type {Array<{ colDef: any, values: Map<string, unknown> }>} */
    const perColDistinct = conflictColDefs.map((colDef) => {
      /** @type {Map<string, unknown>} */
      const values = new Map();
      for (let i = 0; i < entries.length; i += 1) {
        const v = entries[i].payload[colDef.propertyName];
        const k = serializePkPart(canonicalizeConflictValue(colDef, v, d, false));
        if (!values.has(k)) values.set(k, v);
      }
      return { colDef, values };
    });

    const varying = perColDistinct.filter((item) => item.values.size > 1);
    if (varying.length <= 1) {
      /** @type {Record<string, any>} */
      const baseWhere = {};
      for (const item of perColDistinct) {
        if (item.values.size <= 1) {
          const singleVal = item.values.values().next().value;
          baseWhere[item.colDef.propertyName] = eq(singleVal);
        }
      }
      if (varying.length === 0) {
        const rows = await this.find({
          ...scopeOpts,
          where: baseWhere,
          ...(addSelectList ? { addSelect: addSelectList } : {}),
        });
        collectRows(rows);
      } else {
        const varCol = varying[0];
        const vals = Array.from(varCol.values.values());
        const inLimit = Math.min(Math.max(1, maxParams - 64 - conflictColDefs.length), 1000);
        for (const chunkVals of chunkArray(vals, inLimit)) {
          const rows = await this.find({
            ...scopeOpts,
            where: { ...baseWhere, [varCol.colDef.propertyName]: inList(chunkVals) },
            ...(addSelectList ? { addSelect: addSelectList } : {}),
          });
          collectRows(rows);
        }
      }
      return { rows: collectedRows, byKey, byCiKey };
    }

    // Multiple varying composite conflict columns: query via chunked OR of exact tuple predicates
    const tupleChunkSize = Math.max(1, Math.floor((maxParams - 64) / conflictColDefs.length));
    for (const subChunk of chunkArray(entries, tupleChunkSize)) {
      const clauses = subChunk.map((entry) => {
        /** @type {Record<string, any>} */
        const cond = {};
        for (let ci = 0; ci < conflictColDefs.length; ci += 1) {
          const c = conflictColDefs[ci];
          cond[c.propertyName] = eq(entry.payload[c.propertyName]);
        }
        return cond;
      });
      const rows = await this.find({
        ...scopeOpts,
        where: clauses.length === 1 ? clauses[0] : or(clauses),
        ...(addSelectList ? { addSelect: addSelectList } : {}),
      });
      collectRows(rows);
    }
    return { rows: collectedRows, byKey, byCiKey };
  }

  /**
   * Compiles MySQL `IF(<scope>, ...)` guard SQL + params once for a given set of active scopes.
   * @param {Array<{ scopeName: string, builtIn: boolean, failClosed: boolean, condition: any }>} activeScopeEntries
   * @returns {{ sql: string, params: unknown[] }}
   */
  _compileMysqlUpsertScopeGuard(activeScopeEntries) {
    const d = this.dialect;
    /** @type {string[]} */
    const scopeGuardParts = [];
    /** @type {unknown[]} */
    const scopeGuardParams = [];
    let idx = 1;
    for (const sc of activeScopeEntries) {
      const compiled = compileWhere(sc.condition, this.metadata, d, {
        alias: null,
        startIndex: idx,
      });
      if (!compiled.sql) {
        if (sc.failClosed) {
          throw new ScopeError(
            sc.scopeName,
            `Scope "${sc.scopeName}" failed closed: compiled to empty SQL predicate during upsert() on "${this.metadata.name}".`
          );
        }
        continue;
      }
      scopeGuardParts.push(`(${compiled.sql})`);
      for (const p of compiled.params) scopeGuardParams.push(p);
      idx = compiled.nextIndex;
    }
    return {
      sql: scopeGuardParts.join(' AND '),
      params: scopeGuardParams,
    };
  }

  /**
   * Compiles SQLite/Postgres `ON CONFLICT ... DO UPDATE ... WHERE <scope>` SQL + params.
   * @param {Array<{ scopeName: string, builtIn: boolean, failClosed: boolean, condition: any }>} activeScopeEntries
   * @param {number} startIndex
   * @returns {{ sql: string, params: unknown[] }}
   */
  _compileConflictWhereScopeGuard(activeScopeEntries, startIndex) {
    const d = this.dialect;
    /** @type {string[]} */
    const scopeWhereParts = [];
    /** @type {unknown[]} */
    const scopeWhereParams = [];
    let idx = startIndex;
    for (const sc of activeScopeEntries) {
      const compiled = compileWhere(sc.condition, this.metadata, d, {
        alias: this.metadata.table,
        startIndex: idx,
      });
      if (!compiled.sql) {
        if (sc.failClosed) {
          throw new ScopeError(
            sc.scopeName,
            `Scope "${sc.scopeName}" failed closed: compiled to empty SQL predicate during upsert() on "${this.metadata.name}".`
          );
        }
        continue;
      }
      scopeWhereParts.push(`(${compiled.sql})`);
      for (const p of compiled.params) scopeWhereParams.push(p);
      idx = compiled.nextIndex;
    }
    return {
      sql: scopeWhereParts.join(' AND '),
      params: scopeWhereParams,
    };
  }

  /**
   * Executes a single prepared upsert entry (preserves exact single-row semantics including
   * nullable/omitted conflict keys and `insertId` auto-increment lookup on MySQL).
   * @param {{
   *   payload: Record<string, any>,
   *   explicitPkValues: Map<string, { colDef: any, value: unknown }>,
   *   cols: any[],
   *   rowParams: unknown[],
   *   updateCols: string[],
   * }} entry
   * @param {{
   *   tableSql: string,
   *   allCols: any[],
   *   autoIncPk: any,
   *   versionCol: any,
   *   conflictProps: string[],
   *   conflictCols: string[],
   *   conflictColDefs: any[],
   *   conflictSet: Set<string>,
   *   activeScopeEntries: Array<{ scopeName: string, builtIn: boolean, failClosed: boolean, condition: any }>,
   *   scopeProtectedCols: Set<string>,
   *   hasAfterInsertSub: boolean,
   *   options: Record<string, any>,
   * }} ctx
   */
  async _executeUpsertSinglePrepared(entry, ctx) {
    const d = this.dialect;
    const {
      tableSql,
      allCols,
      autoIncPk,
      versionCol,
      conflictProps,
      conflictCols,
      conflictSet,
      activeScopeEntries,
      scopeProtectedCols,
      hasAfterInsertSub,
      options,
    } = ctx;
    const { payload, explicitPkValues, cols, updateCols } = entry;
    if (cols.length === 0) {
      throw new QueryError(`upsert() on "${this.metadata.name}" requires at least one column value to insert.`);
    }
    const params = entry.rowParams.slice();

    const colNamesSql = cols.map((c) => d.quoteIdent(c.columnName)).join(', ');
    const placeholdersSql = cols.map((_, i) => d.placeholder(i + 1)).join(', ');

    let mysqlScopeGuardSql = '';
    /** @type {unknown[]} */
    let mysqlScopeGuardParams = [];
    let hasScopeConflictGuard = false;
    if (d.name === 'mysql' && updateCols.length > 0 && activeScopeEntries.length > 0) {
      const guard = this._compileMysqlUpsertScopeGuard(activeScopeEntries);
      if (guard.sql) {
        mysqlScopeGuardSql = guard.sql;
        mysqlScopeGuardParams = guard.params;
        hasScopeConflictGuard = true;
      }
    }

    let conflictClause;
    if (d.name === 'mysql' && mysqlScopeGuardSql && updateCols.length > 0) {
      conflictClause = d.upsertClause(conflictCols, updateCols, mysqlScopeGuardSql);
      for (let i = 0; i < updateCols.length; i += 1) {
        for (const p of mysqlScopeGuardParams) params.push(p);
      }
    } else {
      conflictClause = d.upsertClause(conflictCols, updateCols);
    }

    // Increment optimistic-locking version atomically on conflict instead of resetting to 1
    if (
      versionCol &&
      !conflictSet.has(versionCol.columnName) &&
      !scopeProtectedCols.has(versionCol.columnName) &&
      updateCols.length > 0
    ) {
      const vCol = d.quoteIdent(versionCol.columnName);
      if (d.name === 'mysql') {
        if (mysqlScopeGuardSql) {
          conflictClause = `${conflictClause}, ${vCol} = IF(${mysqlScopeGuardSql}, ${vCol} + 1, ${vCol})`;
          for (const p of mysqlScopeGuardParams) params.push(p);
        } else {
          conflictClause = `${conflictClause}, ${vCol} = ${vCol} + 1`;
        }
      } else {
        conflictClause = `${conflictClause}, ${vCol} = ${d.quoteIdent(this.metadata.table)}.${vCol} + 1`;
      }
    }

    // On SQLite / Postgres, append active scope WHERE predicates to ON CONFLICT DO UPDATE
    // so a conflicting row owned by another tenant (or soft-deleted) cannot be hijacked or mutated.
    if (d.name !== 'mysql' && updateCols.length > 0 && activeScopeEntries.length > 0) {
      const guard = this._compileConflictWhereScopeGuard(activeScopeEntries, params.length + 1);
      if (guard.sql) {
        hasScopeConflictGuard = true;
        for (const p of guard.params) params.push(p);
        conflictClause = `${conflictClause} WHERE ${guard.sql}`;
      }
    }

    const returnColsSql = buildReturningColsSql(this.metadata, d);

    if (d.supportsReturning) {
      const sql = `INSERT INTO ${tableSql} (${colNamesSql}) VALUES (${placeholdersSql}) ${conflictClause} RETURNING ${returnColsSql}`;
      const res = await this.manager._execQuery(sql, params, {
        entity: this.metadata.name,
        operation: 'upsert',
      });
      if (res.rows[0]) {
        const hasVisibleCols = allCols.some((c) => c.select !== false);
        const hydrated = hydrateRowWithCols(this.metadata, allCols, res.rows[0], {
          decodedJsonFields: extractDecodedJsonFields(res.fields),
          omitHidden: hasVisibleCols,
        });
        if (hasAfterInsertSub) {
          await this.dataSource._emitSubscriber('afterInsert', this.metadata, hydrated, this.manager);
        }
        return hydrated;
      }
      if (hasScopeConflictGuard) {
        return null;
      }
      // ON CONFLICT DO NOTHING returned 0 rows: fetch existing row with active scopes applied
      // (returning null if scope-filtered) without fabricating an entity or emitting afterInsert.
      /** @type {Record<string, any>} */
      const lookupWhere = {};
      let hasAllConflictKeys = true;
      for (const p of conflictProps) {
        const c = this.metadata.getColumn(p);
        const val = payload[c.propertyName];
        if (val === undefined) {
          hasAllConflictKeys = false;
        } else {
          lookupWhere[c.propertyName] = val === null ? isNull() : eq(val);
        }
      }
      return hasAllConflictKeys && Object.keys(lookupWhere).length > 0
        ? await this.findOne({
            where: lookupWhere,
            withDeleted: options.withDeleted,
            ...pickScopeOpts(options),
          })
        : null;
    }

    // Non-RETURNING (MySQL) path:
    // On MySQL with CLIENT_FOUND_ROWS, `INSERT ... ON DUPLICATE KEY UPDATE col = col` returns
    // affectedRows = 1 on a duplicate no-op. Check pre-existing conflict key before inserting
    // when updateCols is empty so duplicate no-ops never spuriously emit `afterInsert`.
    let preExistingConflict = false;
    if (d.name === 'mysql' && updateCols.length === 0) {
      /** @type {Record<string, any>} */
      const preWhere = {};
      let hasAllPreKeys = true;
      for (const p of conflictProps) {
        const c = this.metadata.getColumn(p);
        const val = payload[c.propertyName];
        if (val === undefined) {
          hasAllPreKeys = false;
        } else {
          preWhere[c.propertyName] = val === null ? isNull() : eq(val);
        }
      }
      if (hasAllPreKeys && Object.keys(preWhere).length > 0) {
        const existingBefore = await this.findOne({
          where: preWhere,
          withDeleted: options.withDeleted,
          ...pickScopeOpts(options),
        });
        if (existingBefore) {
          preExistingConflict = true;
        }
      }
    }

    const sql = `INSERT INTO ${tableSql} (${colNamesSql}) VALUES (${placeholdersSql}) ${conflictClause}`;
    const res = await this.manager._execStatement(sql, params, {
      entity: this.metadata.name,
      operation: 'upsert',
    });

    /** @type {Record<string, any>} */
    const lookupWhere = {};
    let hasAllConflictKeys = true;
    for (const p of conflictProps) {
      const c = this.metadata.getColumn(p);
      let val = payload[c.propertyName];
      if (
        val === undefined &&
        c.autoIncrement &&
        res.insertId !== undefined &&
        res.insertId !== 0 &&
        res.insertId !== 0n
      ) {
        val = hydrateColumnValue(c, res.insertId);
        payload[c.propertyName] = val;
      }
      if (val === undefined) {
        hasAllConflictKeys = false;
      } else {
        lookupWhere[c.propertyName] = val === null ? isNull() : eq(val);
      }
    }
    const hasInsertId = res.insertId !== undefined && res.insertId !== 0 && res.insertId !== 0n;
    const isScopedMysql = d.name === 'mysql' && activeScopeEntries.length > 0;
    /** @type {string[]} */
    const extraSelectProps = [];
    if (isScopedMysql) {
      for (const pkCol of this.metadata.getPrimaryColumns()) {
        if (pkCol.select === false) extraSelectProps.push(pkCol.propertyName);
      }
    }
    const singleAddSelect = extraSelectProps.length > 0 ? extraSelectProps : undefined;
    let didPostFetch = false;
    let fetched = null;
    if (hasAllConflictKeys && Object.keys(lookupWhere).length > 0) {
      didPostFetch = true;
      fetched = await this.findOne({
        where: lookupWhere,
        withDeleted: options.withDeleted,
        ...pickScopeOpts(options),
        ...(singleAddSelect ? { addSelect: singleAddSelect } : {}),
      });
    } else if (hasInsertId && autoIncPk) {
      didPostFetch = true;
      const hydratedId = hydrateColumnValue(autoIncPk, res.insertId);
      payload[autoIncPk.propertyName] = hydratedId;
      fetched = await this.findOne({
        where: { [autoIncPk.propertyName]: eq(hydratedId) },
        withDeleted: options.withDeleted,
        ...pickScopeOpts(options),
        ...(singleAddSelect ? { addSelect: singleAddSelect } : {}),
      });
    }

    const autoIncPkUnsupplied = Boolean(autoIncPk && !explicitPkValues.has(autoIncPk.propertyName));
    const didMutate =
      d.name === 'mysql' && updateCols.length === 0
        ? !preExistingConflict && res.rowCount !== 0 && (!autoIncPkUnsupplied || hasInsertId)
        : res.rowCount !== 0;

    // Under CLIENT_FOUND_ROWS or DO NOTHING (`updateCols = []`), a scoped MySQL upsert whose
    // explicit PK collided with another tenant's row can match a DIFFERENT same-tenant row on
    // post-fetch by conflictPaths. Reject mismatched explicit PKs cleanly without emitting afterInsert.
    const hasExplicitPkMismatch =
      isScopedMysql &&
      fetched !== null &&
      explicitPkValues.size > 0 &&
      Array.from(explicitPkValues.entries()).some(
        ([pkProp, { colDef: pkCol, value: expVal }]) =>
          !valuesMatchForColumn(pkCol, fetched[pkProp], expVal, d)
      );

    if (fetched && extraSelectProps.length > 0) {
      for (let h = 0; h < extraSelectProps.length; h += 1) {
        delete fetched[extraSelectProps[h]];
      }
    }

    if (hasExplicitPkMismatch) {
      return null;
    }
    if (fetched) {
      if (didMutate && hasAfterInsertSub) {
        await this.dataSource._emitSubscriber('afterInsert', this.metadata, fetched, this.manager);
      }
      return fetched;
    }
    if (didPostFetch || activeScopeEntries.length > 0 || !didMutate) {
      return null;
    }
    const finalEnt = stripHiddenColumns(this.metadata, this.create(/** @type {any} */ (payload)));
    if (hasAfterInsertSub) {
      await this.dataSource._emitSubscriber('afterInsert', this.metadata, finalEnt, this.manager);
    }
    return finalEnt;
  }

  /**
   * Executes one multi-row batch chunk of homogeneous upsert entries (all sharing identical
   * `cols` and `updateCols`, non-null distinct conflict keys, and distinct explicit PKs).
   * @param {Array<{
   *   index: number,
   *   payload: Record<string, any>,
   *   explicitPkValues: Map<string, { colDef: any, value: unknown }>,
   *   cols: any[],
   *   rowParams: unknown[],
   *   updateCols: string[],
   *   conflictKey: string,
   * }>} chunk
   * @param {any[]} results
   * @param {{
   *   tableSql: string,
   *   allCols: any[],
   *   autoIncPk: any,
   *   versionCol: any,
   *   conflictCols: string[],
   *   conflictColDefs: any[],
   *   conflictSet: Set<string>,
   *   activeScopeEntries: Array<{ scopeName: string, builtIn: boolean, failClosed: boolean, condition: any }>,
   *   scopeProtectedCols: Set<string>,
   *   hasAfterInsertSub: boolean,
   *   options: Record<string, any>,
   *   colNamesSql: string,
   *   baseConflictClause: string,
   *   shouldIncrementVersion: boolean,
   *   mysqlScopeGuard: { sql: string, params: unknown[] } | null,
   *   hiddenConflictCols: any[],
   *   effectiveReturnColsSql: string,
   * }} runCtx
   */
  async _executeUpsertBatchChunk(chunk, results, runCtx) {
    const d = this.dialect;
    const {
      tableSql,
      allCols,
      autoIncPk,
      versionCol,
      conflictColDefs,
      activeScopeEntries,
      hasAfterInsertSub,
      options,
      colNamesSql,
      baseConflictClause,
      shouldIncrementVersion,
      mysqlScopeGuard,
      hiddenConflictCols,
      effectiveReturnColsSql,
    } = runCtx;

    const first = chunk[0];
    const colCount = first.cols.length;
    const updateCols = first.updateCols;
    const chunkLen = chunk.length;

    const { sql: valuesSql, nextIndex } = buildMultiRowPlaceholders(d, chunkLen, colCount, 1);

    /** @type {unknown[]} */
    const chunkParams = new Array(chunkLen * colCount);
    let pOffset = 0;
    for (let i = 0; i < chunkLen; i += 1) {
      const rp = chunk[i].rowParams;
      for (let c = 0; c < colCount; c += 1) {
        chunkParams[pOffset++] = rp[c];
      }
    }

    let conflictClause = baseConflictClause;
    let hasScopeConflictGuard = false;

    if (d.name === 'mysql' && mysqlScopeGuard && mysqlScopeGuard.sql && updateCols.length > 0) {
      hasScopeConflictGuard = true;
      const repeatCount = updateCols.length + (shouldIncrementVersion ? 1 : 0);
      for (let i = 0; i < repeatCount; i += 1) {
        for (let j = 0; j < mysqlScopeGuard.params.length; j += 1) {
          chunkParams.push(mysqlScopeGuard.params[j]);
        }
      }
    } else if (d.name !== 'mysql' && updateCols.length > 0 && activeScopeEntries.length > 0) {
      const guard = this._compileConflictWhereScopeGuard(activeScopeEntries, nextIndex);
      if (guard.sql) {
        hasScopeConflictGuard = true;
        for (let j = 0; j < guard.params.length; j += 1) {
          chunkParams.push(guard.params[j]);
        }
        conflictClause = `${conflictClause} WHERE ${guard.sql}`;
      }
    }

    if (d.supportsReturning) {
      const sql = `INSERT INTO ${tableSql} (${colNamesSql}) VALUES ${valuesSql} ${conflictClause} RETURNING ${effectiveReturnColsSql}`;
      const res = await this.manager._execQuery(sql, chunkParams, {
        entity: this.metadata.name,
        operation: 'upsert',
      });
      const decodedJsonFields = extractDecodedJsonFields(res.fields);
      const hasVisibleCols = allCols.some((c) => c.select !== false);
      const hiddenColsToStrip = this.metadata.target
        ? hasVisibleCols
          ? allCols.filter((c) => c.select === false)
          : allCols.filter((c) => c.select === false && !c.primary)
        : hiddenConflictCols;
      const hasTextConflictCol = conflictColDefs.some((c) => isTextLikeConflictCol(c));
      /** @type {any[]} */
      const hydratedRows = new Array(res.rows.length);
      /** @type {Map<string, any>} */
      const returnedByKey = new Map();
      /** @type {Map<string, any> | null} */
      const returnedByCiKey = hasTextConflictCol ? new Map() : null;
      for (let i = 0; i < res.rows.length; i += 1) {
        const hydrated = hydrateRowWithCols(this.metadata, allCols, res.rows[i], { decodedJsonFields });
        const key = computeRowConflictKey(conflictColDefs, hydrated, d);
        const ciKey = returnedByCiKey ? computeRowConflictKey(conflictColDefs, hydrated, d, true) : null;
        if (hiddenColsToStrip.length > 0) {
          for (let h = 0; h < hiddenColsToStrip.length; h += 1) {
            delete hydrated[hiddenColsToStrip[h].propertyName];
          }
        }
        hydratedRows[i] = hydrated;
        if (key !== null) {
          returnedByKey.set(key, hydrated);
        }
        if (returnedByCiKey && ciKey !== null) {
          returnedByCiKey.set(ciKey, returnedByCiKey.has(ciKey) ? AMBIGUOUS_CI_KEY : hydrated);
        }
      }

      const { matched } = correlateEntriesByConflictKey(
        chunk,
        returnedByKey,
        returnedByCiKey,
        conflictColDefs,
        d,
        { rows: hydratedRows, allowOrderedMultiResidual: true }
      );

      /** @type {typeof chunk} */
      const missingDoNothing = [];
      /** @type {any[]} */
      const mutatedEntities = [];

      for (let i = 0; i < chunkLen; i += 1) {
        const entry = chunk[i];
        if (matched[i] !== undefined) {
          const hydrated = matched[i];
          results[entry.index] = hydrated;
          if (hasAfterInsertSub) mutatedEntities.push(hydrated);
        } else if (hasScopeConflictGuard) {
          results[entry.index] = null;
        } else {
          missingDoNothing.push(entry);
        }
      }

      if (missingDoNothing.length > 0) {
        const fetched = await this._fetchRowsByConflictKeys(missingDoNothing, conflictColDefs, options);
        const { matched: fetchedMatched, matchedCount: fetchedMatchedCount } = correlateEntriesByConflictKey(
          missingDoNothing,
          fetched.byKey,
          fetched.byCiKey,
          conflictColDefs,
          d,
          { rows: fetched.rows, allowOrderedMultiResidual: false }
        );
        const hasUnmatchedDoNothingRows = fetched.rows.length > fetchedMatchedCount;
        const doNothingAddSelect =
          hiddenConflictCols.length > 0 ? hiddenConflictCols.map((c) => c.propertyName) : undefined;
        for (let i = 0; i < missingDoNothing.length; i += 1) {
          const entry = missingDoNothing[i];
          let found = fetchedMatched[i] ?? null;
          if (found === null && hasUnmatchedDoNothingRows) {
            /** @type {Record<string, any>} */
            const lookupWhere = {};
            for (let ci = 0; ci < conflictColDefs.length; ci += 1) {
              const c = conflictColDefs[ci];
              lookupWhere[c.propertyName] = eq(entry.payload[c.propertyName]);
            }
            found = await this.findOne({
              where: lookupWhere,
              withDeleted: options.withDeleted,
              ...pickScopeOpts(options),
              ...(doNothingAddSelect ? { addSelect: doNothingAddSelect } : {}),
            });
          }
          if (found && hiddenConflictCols.length > 0) {
            for (let h = 0; h < hiddenConflictCols.length; h += 1) {
              delete found[hiddenConflictCols[h].propertyName];
            }
          }
          results[entry.index] = found;
        }
      }

      if (hasAfterInsertSub && mutatedEntities.length > 0) {
        for (let i = 0; i < mutatedEntities.length; i += 1) {
          await this.dataSource._emitSubscriber('afterInsert', this.metadata, mutatedEntities[i], this.manager);
        }
      }
      return;
    }

    // Non-RETURNING (MySQL) batched path
    /** @type {{ rows: any[], byKey: Map<string, any>, byCiKey: Map<string, any> | null } | null} */
    let preFetched = null;
    /** @type {Array<any | undefined> | null} */
    let preMatched = null;
    if (d.name === 'mysql' && updateCols.length === 0) {
      preFetched = await this._fetchRowsByConflictKeys(chunk, conflictColDefs, options);
      preMatched = correlateEntriesByConflictKey(
        chunk,
        preFetched.byKey,
        preFetched.byCiKey,
        conflictColDefs,
        d,
        { rows: preFetched.rows, allowOrderedMultiResidual: false }
      ).matched;
    }

    const sql = `INSERT INTO ${tableSql} (${colNamesSql}) VALUES ${valuesSql} ${conflictClause}`;
    const res = await this.manager._execStatement(sql, chunkParams, {
      entity: this.metadata.name,
      operation: 'upsert',
    });

    /** @type {string[]} */
    const extraSelectProps = [];
    const isScopedMysql = d.name === 'mysql' && activeScopeEntries.length > 0;
    if (isScopedMysql) {
      for (const pkCol of this.metadata.getPrimaryColumns()) {
        if (pkCol.select === false) extraSelectProps.push(pkCol.propertyName);
      }
    }

    const fetchedLookup = await this._fetchRowsByConflictKeys(chunk, conflictColDefs, options, extraSelectProps);
    const { matched: fetchedMatched, matchedCount: fetchedMatchedCount } = correlateEntriesByConflictKey(
      chunk,
      fetchedLookup.byKey,
      fetchedLookup.byCiKey,
      conflictColDefs,
      d,
      { rows: fetchedLookup.rows, allowOrderedMultiResidual: false }
    );
    const hasUnmatchedFetchedRows = fetchedLookup.rows.length > fetchedMatchedCount;
    const hasInsertId = res.insertId !== undefined && res.insertId !== 0 && res.insertId !== 0n;
    const stripPostFetchProps = Array.from(
      new Set(hiddenConflictCols.map((c) => c.propertyName).concat(extraSelectProps))
    );
    const fallbackAddSelect = stripPostFetchProps.length > 0 ? stripPostFetchProps : undefined;

    for (let i = 0; i < chunkLen; i += 1) {
      const entry = chunk[i];
      let fetched = fetchedMatched[i] ?? null;
      if (
        fetched === null &&
        res.rowCount > 0 &&
        (activeScopeEntries.length === 0 || hasUnmatchedFetchedRows)
      ) {
        /** @type {Record<string, any>} */
        const lookupWhere = {};
        for (let ci = 0; ci < conflictColDefs.length; ci += 1) {
          const c = conflictColDefs[ci];
          lookupWhere[c.propertyName] = eq(entry.payload[c.propertyName]);
        }
        fetched = await this.findOne({
          where: lookupWhere,
          withDeleted: options.withDeleted,
          ...pickScopeOpts(options),
          ...(fallbackAddSelect ? { addSelect: fallbackAddSelect } : {}),
        });
      }

      const autoIncPkUnsupplied = Boolean(autoIncPk && !entry.explicitPkValues.has(autoIncPk.propertyName));
      let preExistingConflict = Boolean(preMatched && preMatched[i] !== undefined);
      if (!preExistingConflict && preFetched && fetched !== null) {
        const fetchedExactKey = computeRowConflictKey(conflictColDefs, fetched, d);
        if (fetchedExactKey !== null && preFetched.byKey.has(fetchedExactKey)) {
          preExistingConflict = true;
        }
      }

      const didMutate =
        d.name === 'mysql' && updateCols.length === 0
          ? !preExistingConflict && res.rowCount !== 0 && (!autoIncPkUnsupplied || hasInsertId)
          : res.rowCount !== 0;

      const hasExplicitPkMismatch =
        isScopedMysql &&
        fetched !== null &&
        entry.explicitPkValues.size > 0 &&
        Array.from(entry.explicitPkValues.entries()).some(
          ([pkProp, { colDef: pkCol, value: expVal }]) =>
            !valuesMatchForColumn(pkCol, fetched[pkProp], expVal, d)
        );

      if (fetched && stripPostFetchProps.length > 0) {
        for (let h = 0; h < stripPostFetchProps.length; h += 1) {
          delete fetched[stripPostFetchProps[h]];
        }
      }

      if (hasExplicitPkMismatch) {
        results[entry.index] = null;
      } else if (fetched) {
        if (didMutate && hasAfterInsertSub) {
          await this.dataSource._emitSubscriber('afterInsert', this.metadata, fetched, this.manager);
        }
        results[entry.index] = fetched;
      } else {
        // Post-fetch lookup always runs for batched MySQL chunks; if the row cannot be found
        // under conflictPaths (e.g. collided on PK or a secondary UNIQUE index), never fabricate
        // an unpersisted entity or emit afterInsert.
        results[entry.index] = null;
      }
    }
  }

  /**
   * Inserts or updates one or more rows on conflict using `dialect.upsertClause(conflictCols, updateCols)`.
   * Multi-row arrays use safe parameter-chunked `INSERT INTO ... VALUES (...), (...) ON CONFLICT / ON DUPLICATE KEY UPDATE` batching.
   * Enforces automatic scopes on conflict updates (table-qualified `WHERE` on SQLite/Postgres;
   * conflict-key scope verification & conditional `IF()` guards on MySQL) and prevents ownership columns from being overwritten.
   * @param {Partial<T> | Array<Partial<T>>} data
   * @param {string[] | { conflictPaths: string[] }} conflictPathsOrOpts
   * @param {Record<string, any>} [options]
   */
  async upsert(data, conflictPathsOrOpts, options = {}) {
    const isArray = Array.isArray(data);
    const items = isArray ? data : [data];
    const conflictProps = Array.isArray(conflictPathsOrOpts)
      ? conflictPathsOrOpts
      : conflictPathsOrOpts?.conflictPaths;

    if (!Array.isArray(conflictProps) || conflictProps.length === 0) {
      throw new QueryError(`upsert() on "${this.metadata.name}" requires non-empty conflictPaths.`);
    }

    const conflictColDefs = [];
    const conflictCols = [];
    /** @type {Set<string>} */
    const conflictSet = new Set();
    const dedupConflictProps = [];
    for (const p of conflictProps) {
      assertSafeKey(String(p));
      const c = this.metadata.getColumn(p);
      if (!c) {
        throw new QueryError(`Unknown conflict column "${p}" in upsert() for "${this.metadata.name}".`);
      }
      if (conflictSet.has(c.columnName)) continue;
      conflictSet.add(c.columnName);
      conflictColDefs.push(c);
      conflictCols.push(c.columnName);
      dedupConflictProps.push(c.propertyName);
    }

    const d = this.dialect;
    const tableSql = quoteTableName(d, this.metadata.table, this.metadata.schema);
    const versionCol = this.metadata.getVersionColumn();

    // Resolve and validate active automatic scopes (including built-in soft-delete) for upsert conflict protection
    const activeScopeEntries = collectScopeWhereEntries(this.dataSource.scopes, this.metadata, options);
    /** @type {Set<string>} */
    const scopeProtectedCols = new Set();
    for (const sc of activeScopeEntries) {
      const info = inspectScopeConditionColumns(sc.condition, this.metadata);
      for (const colName of info.referencedColumns) {
        scopeProtectedCols.add(colName);
      }
      if (d.name === 'mysql') {
        if (sc.builtIn) {
          throw new ScopeError(
            sc.scopeName,
            `MySQL upsert() on "${this.metadata.name}" cannot safely enforce built-in scope "${sc.scopeName}" (e.g. soft-delete); pass { withDeleted: true } or disable the scope explicitly via unscoped/withoutScopes.`
          );
        }
        const allEqInConflict =
          !info.hasComplexPredicate &&
          info.eqColumns.size > 0 &&
          Array.from(info.eqColumns).every((c) => conflictSet.has(c));
        if (!allEqInConflict) {
          throw new ScopeError(
            sc.scopeName,
            `MySQL upsert() on "${this.metadata.name}" cannot safely enforce scope "${sc.scopeName}" unless all scope equality columns are included in conflictPaths (or disable scope explicitly via unscoped/withoutScopes).`
          );
        }
      }
    }

    if (items.length === 0) {
      return [];
    }

    const allCols = this.metadata.getColumns();
    const pkCols = this.metadata.getPrimaryColumns();
    const autoIncPk = pkCols.find((c) => c.autoIncrement) ?? null;
    const insertScopeChecks = compileInsertScopeChecks(this.metadata, activeScopeEntries);
    const hasScopeBeforeInsert = hasActiveScopeHook(this.dataSource.scopes, this.metadata, 'beforeInsert', options);
    const hasScopeBeforeUpdate = hasActiveScopeHook(this.dataSource.scopes, this.metadata, 'beforeUpdate', options);
    const hasBeforeInsertSub = this.dataSource._hasSubscribersFor('beforeInsert', this.metadata);
    const hasAfterInsertSub = this.dataSource._hasSubscribersFor('afterInsert', this.metadata);

    const now = new Date();
    /** @type {Array<{
     *   index: number,
     *   payload: Record<string, any>,
     *   explicitPkValues: Map<string, { colDef: any, value: unknown }>,
     *   cols: any[],
     *   rowParams: unknown[],
     *   updateCols: string[],
     *   shapeSig: string,
     *   conflictKey: string | null,
     *   explicitPkKey: string | null,
     *   canBatch: boolean,
     * }>} */
    const prepared = new Array(items.length);

    for (let i = 0; i < items.length; i += 1) {
      let payload = toSafePlainObject(items[i]);
      if (hasScopeBeforeInsert) {
        payload = applyScopeMutationHook(this.dataSource.scopes, this.metadata, 'beforeInsert', payload, options);
      }
      if (hasScopeBeforeUpdate) {
        payload = applyScopeMutationHook(this.dataSource.scopes, this.metadata, 'beforeUpdate', payload, options);
      }

      // Snapshot caller-supplied PKs BEFORE auto-generating defaults (e.g. UUIDv7)
      /** @type {Map<string, { colDef: any, value: unknown }>} */
      const explicitPkValues = new Map();
      for (let pi = 0; pi < pkCols.length; pi += 1) {
        const pkCol = pkCols[pi];
        if (
          Object.prototype.hasOwnProperty.call(payload, pkCol.propertyName) &&
          payload[pkCol.propertyName] !== undefined &&
          payload[pkCol.propertyName] !== null
        ) {
          explicitPkValues.set(pkCol.propertyName, { colDef: pkCol, value: payload[pkCol.propertyName] });
        }
      }

      // Columns the caller omitted and that only carry an INSERT-time default. They belong in the INSERT
      // column list but must stay out of the conflict UPDATE: otherwise upserting `{ id, amount }` would
      // reset every other defaulted column (flags, generated UUIDs, ...) of the existing row.
      // `@UpdateDateColumn` is the exception: it is meant to refresh on every update.
      /** @type {Set<string> | null} */
      let insertOnlyDefaults = null;
      for (let ci = 0; ci < allCols.length; ci += 1) {
        const colDef = allCols[ci];
        if (payload[colDef.propertyName] === undefined) {
          if (colDef.autoIncrement) continue;
          const generated = generateColumnDefault(colDef, now);
          if (generated !== undefined) {
            payload[colDef.propertyName] = generated;
            if (!colDef.isUpdatedAt) {
              if (!insertOnlyDefaults) insertOnlyDefaults = new Set();
              insertOnlyDefaults.add(colDef.propertyName);
            }
          }
        }
      }

      if (hasBeforeInsertSub) {
        await this.dataSource._emitSubscriber('beforeInsert', this.metadata, payload, this.manager);
      }

      // Enforce active scope equality constraints against the final payload before executing any SQL
      if (insertScopeChecks.length > 0) {
        enforceCompiledInsertScopeChecks(this.metadata, payload, insertScopeChecks, d);
      }

      /** @type {any[]} */
      const cols = [];
      /** @type {unknown[]} */
      const rowParams = [];
      /** @type {string[]} */
      const updateCols = [];
      const useBitmask = allCols.length <= 25;
      let colMask = 0;
      let updMask = 0;
      let colSigStr = '';
      let updSigStr = '';

      for (let ci = 0; ci < allCols.length; ci += 1) {
        const colDef = allCols[ci];
        const val = payload[colDef.propertyName];
        if (val === undefined) continue;
        cols.push(colDef);
        rowParams.push(serializeColumnValue(colDef, val, d));
        if (useBitmask) colMask |= 1 << ci;
        else colSigStr += `${ci},`;
        if (
          !conflictSet.has(colDef.columnName) &&
          !scopeProtectedCols.has(colDef.columnName) &&
          !(insertOnlyDefaults && insertOnlyDefaults.has(colDef.propertyName)) &&
          !colDef.primary &&
          !colDef.isCreatedAt &&
          !colDef.isVersion
        ) {
          updateCols.push(colDef.columnName);
          if (useBitmask) updMask |= 1 << ci;
          else updSigStr += `${ci},`;
        }
      }

      const hasTextConflictCol = conflictColDefs.some((c) => isTextLikeConflictCol(c));
      const conflictKey = computeRowConflictKey(conflictColDefs, payload, d);
      const conflictKeyCI = hasTextConflictCol
        ? computeRowConflictKey(conflictColDefs, payload, d, true)
        : null;
      let explicitPkKey = null;
      if (pkCols.length > 0 && explicitPkValues.size === pkCols.length) {
        if (pkCols.length === 1) {
          const pkCol = pkCols[0];
          explicitPkKey = serializePkPart(
            canonicalizeConflictValue(pkCol, explicitPkValues.get(pkCol.propertyName).value, d, false)
          );
        } else {
          explicitPkKey = JSON.stringify(
            pkCols.map((pkCol) =>
              serializePkPart(
                canonicalizeConflictValue(pkCol, explicitPkValues.get(pkCol.propertyName).value, d, false)
              )
            )
          );
        }
      }

      prepared[i] = {
        index: i,
        payload,
        explicitPkValues,
        cols,
        rowParams,
        updateCols,
        shapeSig: useBitmask ? colMask * 33554432 + updMask : `${colSigStr}|${updSigStr}`,
        conflictKey,
        conflictKeyCI,
        explicitPkKey,
        canBatch: cols.length > 0 && conflictKey !== null,
      };
    }

    const singleCtx = {
      tableSql,
      allCols,
      autoIncPk,
      versionCol,
      conflictProps: dedupConflictProps,
      conflictCols,
      conflictColDefs,
      conflictSet,
      activeScopeEntries,
      scopeProtectedCols,
      hasAfterInsertSub,
      options,
    };

    if (prepared.length === 1) {
      const singleResult = await this._executeUpsertSinglePrepared(prepared[0], singleCtx);
      return isArray ? [singleResult] : singleResult;
    }

    const maxParams = getMaxBatchParams(d);
    const hiddenConflictCols = conflictColDefs.filter((c) => c.select === false);
    let effectiveReturnColsSql = '';
    if (d.supportsReturning) {
      const visibleCols = allCols.filter((c) => c.select !== false);
      const baseRetCols = visibleCols.length > 0 ? visibleCols : pkCols;
      const retColNames = new Set(baseRetCols.map((c) => c.columnName));
      const extraRetCols = hiddenConflictCols.filter((c) => !retColNames.has(c.columnName));
      effectiveReturnColsSql = [...baseRetCols, ...extraRetCols]
        .map((c) => d.quoteIdent(c.columnName))
        .join(', ');
    }

    /** @type {any[]} */
    const results = new Array(prepared.length);

    let runStart = 0;
    while (runStart < prepared.length) {
      const first = prepared[runStart];
      if (!first.canBatch) {
        results[first.index] = await this._executeUpsertSinglePrepared(first, singleCtx);
        runStart += 1;
        continue;
      }

      let runEnd = runStart + 1;
      while (
        runEnd < prepared.length &&
        prepared[runEnd].canBatch &&
        prepared[runEnd].shapeSig === first.shapeSig
      ) {
        runEnd += 1;
      }

      if (runEnd - runStart === 1) {
        results[first.index] = await this._executeUpsertSinglePrepared(first, singleCtx);
        runStart = runEnd;
        continue;
      }

      const cols = first.cols;
      const updateCols = first.updateCols;
      const colNamesSql = cols.map((c) => d.quoteIdent(c.columnName)).join(', ');
      const shouldIncrementVersion = Boolean(
        versionCol &&
          !conflictSet.has(versionCol.columnName) &&
          !scopeProtectedCols.has(versionCol.columnName) &&
          updateCols.length > 0
      );

      let mysqlScopeGuard = null;
      let fixedClauseParams = 0;
      if (d.name === 'mysql' && updateCols.length > 0 && activeScopeEntries.length > 0) {
        const compiledGuard = this._compileMysqlUpsertScopeGuard(activeScopeEntries);
        if (compiledGuard.sql) {
          mysqlScopeGuard = compiledGuard;
          fixedClauseParams = compiledGuard.params.length * (updateCols.length + (shouldIncrementVersion ? 1 : 0));
        }
      } else if (d.name !== 'mysql' && updateCols.length > 0 && activeScopeEntries.length > 0) {
        const sampleGuard = this._compileConflictWhereScopeGuard(activeScopeEntries, 1);
        fixedClauseParams = sampleGuard.params.length;
      }

      let baseConflictClause =
        d.name === 'mysql' && mysqlScopeGuard
          ? d.upsertClause(conflictCols, updateCols, mysqlScopeGuard.sql)
          : d.upsertClause(conflictCols, updateCols);

      if (shouldIncrementVersion) {
        const vCol = d.quoteIdent(versionCol.columnName);
        if (d.name === 'mysql') {
          if (mysqlScopeGuard) {
            baseConflictClause = `${baseConflictClause}, ${vCol} = IF(${mysqlScopeGuard.sql}, ${vCol} + 1, ${vCol})`;
          } else {
            baseConflictClause = `${baseConflictClause}, ${vCol} = ${vCol} + 1`;
          }
        } else {
          baseConflictClause = `${baseConflictClause}, ${vCol} = ${d.quoteIdent(this.metadata.table)}.${vCol} + 1`;
        }
      }

      const availableForRows = Math.max(cols.length, maxParams - fixedClauseParams);
      const rowsPerChunk = Math.max(1, Math.floor(availableForRows / cols.length));

      const runCtx = {
        tableSql,
        allCols,
        autoIncPk,
        versionCol,
        conflictCols,
        conflictColDefs,
        conflictSet,
        activeScopeEntries,
        scopeProtectedCols,
        hasAfterInsertSub,
        options,
        colNamesSql,
        baseConflictClause,
        shouldIncrementVersion,
        mysqlScopeGuard,
        hiddenConflictCols,
        effectiveReturnColsSql,
      };

      // Split run into chunks respecting parameter cap AND ensuring no duplicate conflict keys
      // (including case-insensitive text variants) or duplicate explicit PKs appear in the same
      // statement (prevents PG 21000 / MySQL & SQLite NOCASE collisions and keeps key mapping exact).
      /** @type {any[]} */
      let chunk = [];
      /** @type {Set<string>} */
      const seenConflictKeys = new Set();
      /** @type {Set<string>} */
      const seenConflictCiKeys = new Set();
      /** @type {Set<string>} */
      const seenPkKeys = new Set();

      const flushChunk = async () => {
        if (chunk.length === 0) return;
        if (chunk.length === 1) {
          results[chunk[0].index] = await this._executeUpsertSinglePrepared(chunk[0], singleCtx);
        } else {
          await this._executeUpsertBatchChunk(chunk, results, runCtx);
        }
        chunk = [];
        seenConflictKeys.clear();
        seenConflictCiKeys.clear();
        seenPkKeys.clear();
      };

      for (let i = runStart; i < runEnd; i += 1) {
        const entry = prepared[i];
        const keyDup = seenConflictKeys.has(/** @type {string} */ (entry.conflictKey));
        const ciKeyDup = entry.conflictKeyCI !== null && seenConflictCiKeys.has(entry.conflictKeyCI);
        const pkDup = entry.explicitPkKey !== null && seenPkKeys.has(entry.explicitPkKey);
        if (chunk.length >= rowsPerChunk || keyDup || ciKeyDup || pkDup) {
          await flushChunk();
        }
        chunk.push(entry);
        seenConflictKeys.add(/** @type {string} */ (entry.conflictKey));
        if (entry.conflictKeyCI !== null) {
          seenConflictCiKeys.add(entry.conflictKeyCI);
        }
        if (entry.explicitPkKey !== null) {
          seenPkKeys.add(entry.explicitPkKey);
        }
      }
      await flushChunk();

      runStart = runEnd;
    }

    return results;
  }

  /**
   * Hard-deletes rows matching `criteria` (PK value, PK array, or WhereCondition).
   * Honors `cascade: ['remove']` relations and emits `beforeRemove`/`afterRemove` subscribers.
   * @param {any} criteria
   * @param {Record<string, any>} [options]
   * @returns {Promise<{ affected: number }>}
   */
  async delete(criteria, options = {}) {
    if (Array.isArray(criteria) && criteria.length === 0) {
      return { affected: 0 };
    }
    const d = this.dialect;
    const tableSql = quoteTableName(d, this.metadata.table, this.metadata.schema);
    const whereObj = normalizeCriteria(this.metadata, criteria);
    const whereBuilt = buildScopedWhere(
      this.dataSource,
      this.metadata,
      whereObj,
      {
        withDeleted: true,
        unscoped: options.unscoped,
        withoutScopes: options.withoutScopes,
        requireUserWhere: !options.allowEmptyCriteria,
        _rejectUndefinedWhere: true,
      },
      1
    );

    const hasSubscribers =
      this.dataSource._hasSubscribersFor('beforeRemove', this.metadata) ||
      this.dataSource._hasSubscribersFor('afterRemove', this.metadata);

    const cascadeRemoveRels = Object.entries(this.metadata.relations).filter(
      ([, rel]) => rel.cascade && rel.cascade.has('remove')
    );

    const execDelete = async (mgr) => {
      const repo = mgr === this.manager ? this : mgr.getRepository(this.metadata);
      let targets = null;
      if (hasSubscribers || cascadeRemoveRels.length > 0) {
        targets = await repo.find({
          where: whereObj,
          withDeleted: true,
          unscoped: options.unscoped,
          withoutScopes: options.withoutScopes,
        });
        if (hasSubscribers) {
          for (const ent of targets) {
            await this.dataSource._emitSubscriber('beforeRemove', this.metadata, ent, mgr, whereObj);
          }
        }
      }

      /** @type {Array<{ targetRepo: Repository<any>, pkProp: string, values: unknown[] }>} */
      const postDeleteOwningTargets = [];

      if (cascadeRemoveRels.length > 0 && targets && targets.length > 0) {
        for (const [relName, rel] of cascadeRemoveRels) {
          const resolved = this.metadata.resolveRelation(relName);
          if (!resolved) continue;
          const targetRepo = mgr.getRepository(resolved.targetMeta);

          if (rel.kind === 'oneToMany' || (rel.kind === 'oneToOne' && !rel.isOwning)) {
            const parentVals = Array.from(
              new Map(
                targets
                  .map((t) => t[resolved.sourcePk.propertyName])
                  .filter((v) => v !== null && v !== undefined)
                  .map((v) => [serializePkPart(v), v])
              ).values()
            );
            if (parentVals.length > 0) {
              for (const chunk of chunkArray(parentVals, IN_CHUNK_SIZE)) {
                await targetRepo.delete(
                  { [resolved.inverseFkCol.propertyName]: inList(chunk) },
                  { unscoped: options.unscoped, withoutScopes: options.withoutScopes }
                );
              }
            }
          } else if (rel.kind === 'manyToMany') {
            const parentVals = Array.from(
              new Map(
                targets
                  .map((t) => t[resolved.sourcePk.propertyName])
                  .filter((v) => v !== null && v !== undefined)
                  .map((v) => [serializePkPart(v), v])
              ).values()
            );
            if (parentVals.length > 0) {
              const jtTableSql = quoteTableName(d, resolved.joinTableName, resolved.joinTableSchema);
              for (const chunk of chunkArray(parentVals, IN_CHUNK_SIZE)) {
                const delParams = chunk.map((v) => serializeColumnValue(resolved.sourcePk, v, d));
                const phs = delParams.map((_, i) => d.placeholder(i + 1)).join(', ');
                await mgr._execStatement(
                  `DELETE FROM ${jtTableSql} WHERE ${d.quoteIdent(resolved.joinColumn)} IN (${phs})`,
                  delParams,
                  { entity: this.metadata.name, operation: 'manyToMany.cascadeRemove' }
                );
              }
            }
          } else if (rel.kind === 'manyToOne' || (rel.kind === 'oneToOne' && rel.isOwning)) {
            const fkVals = Array.from(
              new Map(
                targets
                  .map((t) => t[resolved.fkCol.propertyName])
                  .filter((v) => v !== null && v !== undefined)
                  .map((v) => [serializePkPart(v), v])
              ).values()
            );
            if (fkVals.length > 0) {
              postDeleteOwningTargets.push({
                targetRepo,
                pkProp: resolved.targetPk.propertyName,
                values: fkVals,
              });
            }
          }
        }
      }

      const sql = `DELETE FROM ${tableSql} ${whereBuilt.sql}`;
      const res = await mgr._execStatement(sql, whereBuilt.params, {
        entity: this.metadata.name,
        operation: 'delete',
      });

      for (const item of postDeleteOwningTargets) {
        for (const chunk of chunkArray(item.values, IN_CHUNK_SIZE)) {
          await item.targetRepo.delete(
            { [item.pkProp]: inList(chunk) },
            { unscoped: options.unscoped, withoutScopes: options.withoutScopes }
          );
        }
      }

      if (hasSubscribers && targets && res.rowCount > 0) {
        for (const ent of targets) {
          await this.dataSource._emitSubscriber('afterRemove', this.metadata, ent, mgr, whereObj);
        }
      }

      return { affected: res.rowCount };
    };

    if (cascadeRemoveRels.length > 0) {
      return this.manager.transaction(execDelete);
    }
    return execDelete(this.manager);
  }

  /**
   * Soft-deletes rows matching `criteria` by setting `deletedAt = now` (and incrementing `@VersionColumn` if present).
   * @param {any} criteria
   * @param {Record<string, any>} [options]
   * @returns {Promise<{ affected: number }>}
   */
  async softDelete(criteria, options = {}) {
    const deletedAtCol = this.metadata.getDeletedAtColumn();
    if (!deletedAtCol) {
      throw new QueryError(
        `Entity "${this.metadata.name}" does not have a col.deletedAt() column; softDelete() is not supported.`
      );
    }
    if (Array.isArray(criteria) && criteria.length === 0) {
      return { affected: 0 };
    }

    const d = this.dialect;
    const tableSql = quoteTableName(d, this.metadata.table, this.metadata.schema);
    const whereObj = normalizeCriteria(this.metadata, criteria);

    // Pre-validate user WHERE before fetching targets / emitting subscribers
    const precheck = compileWhere(whereObj, this.metadata, d, { startIndex: 1, rejectUndefined: true });
    if (!options.allowEmptyCriteria && !precheck.sql) {
      throw new QueryError(
        `Refusing to execute unfiltered softDelete() on "${this.metadata.name}": criteria compiled to an empty WHERE predicate.`
      );
    }

    const hasSoftSubs =
      this.dataSource._hasSubscribersFor('beforeSoftRemove', this.metadata) ||
      this.dataSource._hasSubscribersFor('afterSoftRemove', this.metadata);

    let targets = null;
    if (hasSoftSubs) {
      targets = await this.find({
        where: whereObj,
        withDeleted: options.withDeleted,
        ...pickScopeOpts(options),
      });
      for (const ent of targets) {
        await this.dataSource._emitSubscriber('beforeSoftRemove', this.metadata, ent, this.manager, whereObj);
      }
    }

    const now = new Date();
    /** @type {string[]} */
    const setParts = [`${d.quoteIdent(deletedAtCol.columnName)} = ${d.placeholder(1)}`];
    /** @type {unknown[]} */
    const params = [serializeColumnValue(deletedAtCol, now, d)];
    let idx = 2;

    const updatedAtCol = this.metadata.getUpdatedAtColumn();
    if (updatedAtCol) {
      setParts.push(`${d.quoteIdent(updatedAtCol.columnName)} = ${d.placeholder(idx++)}`);
      params.push(serializeColumnValue(updatedAtCol, now, d));
    }

    const versionCol = this.metadata.getVersionColumn();
    if (versionCol) {
      setParts.push(`${d.quoteIdent(versionCol.columnName)} = ${d.quoteIdent(versionCol.columnName)} + 1`);
    }

    const whereBuilt = buildScopedWhere(
      this.dataSource,
      this.metadata,
      whereObj,
      { ...options, requireUserWhere: !options.allowEmptyCriteria, _rejectUndefinedWhere: true },
      idx
    );
    for (const p of whereBuilt.params) params.push(p);

    const sql = `UPDATE ${tableSql} SET ${setParts.join(', ')} ${whereBuilt.sql}`;
    const res = await this.manager._execStatement(sql, params, {
      entity: this.metadata.name,
      operation: 'softDelete',
    });

    if (targets && res.rowCount > 0) {
      for (const ent of targets) {
        ent[deletedAtCol.propertyName] = now;
        if (updatedAtCol) ent[updatedAtCol.propertyName] = now;
        if (versionCol && typeof ent[versionCol.propertyName] === 'number') {
          ent[versionCol.propertyName] += 1;
        }
        await this.dataSource._emitSubscriber('afterSoftRemove', this.metadata, ent, this.manager, whereObj);
      }
    }

    return { affected: res.rowCount };
  }

  /**
   * Restores soft-deleted rows matching `criteria` by setting `deletedAt = NULL` (and incrementing `@VersionColumn` if present).
   * @param {any} criteria
   * @param {Record<string, any>} [options]
   * @returns {Promise<{ affected: number }>}
   */
  async restore(criteria, options = {}) {
    const deletedAtCol = this.metadata.getDeletedAtColumn();
    if (!deletedAtCol) {
      throw new QueryError(
        `Entity "${this.metadata.name}" does not have a col.deletedAt() column; restore() is not supported.`
      );
    }
    if (Array.isArray(criteria) && criteria.length === 0) {
      return { affected: 0 };
    }

    const d = this.dialect;
    const tableSql = quoteTableName(d, this.metadata.table, this.metadata.schema);
    const whereObj = normalizeCriteria(this.metadata, criteria);

    // Pre-validate user WHERE before adding the `deleted_at IS NOT NULL` guard so empty criteria never bypasses protection
    const precheck = compileWhere(whereObj, this.metadata, d, { startIndex: 1, rejectUndefined: true });
    if (!options.allowEmptyCriteria && !precheck.sql) {
      throw new QueryError(
        `Refusing to execute unfiltered restore() on "${this.metadata.name}": criteria compiled to an empty WHERE predicate.`
      );
    }

    const now = new Date();

    /** @type {string[]} */
    const setParts = [`${d.quoteIdent(deletedAtCol.columnName)} = NULL`];
    /** @type {unknown[]} */
    const params = [];
    let idx = 1;

    const updatedAtCol = this.metadata.getUpdatedAtColumn();
    if (updatedAtCol) {
      setParts.push(`${d.quoteIdent(updatedAtCol.columnName)} = ${d.placeholder(idx++)}`);
      params.push(serializeColumnValue(updatedAtCol, now, d));
    }

    const versionCol = this.metadata.getVersionColumn();
    if (versionCol) {
      setParts.push(`${d.quoteIdent(versionCol.columnName)} = ${d.quoteIdent(versionCol.columnName)} + 1`);
    }

    const whereBuilt = buildScopedWhere(
      this.dataSource,
      this.metadata,
      whereObj,
      { ...options, withDeleted: true, requireUserWhere: !options.allowEmptyCriteria, _rejectUndefinedWhere: true },
      idx
    );
    for (const p of whereBuilt.params) params.push(p);

    const notNullGuard = `(${d.quoteIdent(deletedAtCol.columnName)} IS NOT NULL)`;
    const finalWhereSql = whereBuilt.sql
      ? `${whereBuilt.sql} AND ${notNullGuard}`
      : `WHERE ${notNullGuard}`;

    const sql = `UPDATE ${tableSql} SET ${setParts.join(', ')} ${finalWhereSql}`;
    const res = await this.manager._execStatement(sql, params, {
      entity: this.metadata.name,
      operation: 'restore',
    });

    return { affected: res.rowCount };
  }
}
