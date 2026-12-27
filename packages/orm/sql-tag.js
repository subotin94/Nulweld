// @ts-check

const SQL_FRAGMENT_BRAND = Symbol.for('nulweld.orm.sqlFragment');

/**
 * @typedef {{ type: 'raw', text: string } | { type: 'param', value: unknown } | { type: 'ident', parts: string[] }} SqlSegment
 */

/**
 * Immutable auto-parameterized SQL fragment produced by the `sql` tagged template.
 */
export class SqlFragment {
  /**
   * @param {SqlSegment[]} segments
   */
  constructor(segments) {
    /** @type {readonly SqlSegment[]} */
    this.segments = Object.freeze(segments.slice());
    this[SQL_FRAGMENT_BRAND] = true;
    Object.freeze(this);
  }

  /**
   * Compiles this SQL fragment for a specific SqlDialect.
   * @param {{ quoteIdent(name: string): string, placeholder(index1Based: number): string }} dialect
   * @param {number} [startIndex=1]
   * @returns {{ text: string, params: unknown[], nextIndex: number }}
   */
  compile(dialect, startIndex = 1) {
    return compileSql(this, dialect, startIndex);
  }
}

/**
 * Checks if a value is a SqlFragment.
 * @param {unknown} value
 * @returns {value is SqlFragment}
 */
export function isSqlFragment(value) {
  return Boolean(value && typeof value === 'object' && /** @type {any} */ (value)[SQL_FRAGMENT_BRAND] === true);
}

/**
 * Compiles a SqlFragment into dialect-specific SQL text + parameter array.
 * @param {SqlFragment} fragment
 * @param {{ quoteIdent(name: string): string, placeholder(index1Based: number): string }} dialect
 * @param {number} [startIndex=1]
 * @returns {{ text: string, params: unknown[], nextIndex: number }}
 */
export function compileSql(fragment, dialect, startIndex = 1) {
  if (!isSqlFragment(fragment)) {
    throw new TypeError('compileSql() requires a SqlFragment');
  }
  let text = '';
  /** @type {unknown[]} */
  const params = [];
  let idx = startIndex;

  for (const seg of fragment.segments) {
    if (seg.type === 'raw') {
      text += seg.text;
    } else if (seg.type === 'ident') {
      text += seg.parts.map((part) => dialect.quoteIdent(part)).join('.');
    } else if (seg.type === 'param') {
      text += dialect.placeholder(idx);
      idx += 1;
      params.push(seg.value);
    }
  }

  return { text, params, nextIndex: idx };
}

/**
 * Auto-parameterized `sql` tagged template.
 * Every interpolated `${value}` becomes a bound parameter unless it is another `SqlFragment`
 * (created via nested `sql\`...\``, `sql.ident(...)`, `sql.raw(...)`, or `sql.join(...)`).
 *
 * @param {TemplateStringsArray} strings
 * @param {...unknown} values
 * @returns {SqlFragment}
 */
export function sql(strings, ...values) {
  if (!Array.isArray(strings) || !Object.prototype.hasOwnProperty.call(strings, 'raw')) {
    throw new TypeError('sql must be called as a tagged template literal: sql`SELECT ...`');
  }
  /** @type {SqlSegment[]} */
  const segments = [];

  for (let i = 0; i < strings.length; i += 1) {
    const chunk = strings[i];
    if (chunk.length > 0) {
      segments.push({ type: 'raw', text: chunk });
    }
    if (i < values.length) {
      const val = values[i];
      if (isSqlFragment(val)) {
        for (const inner of val.segments) {
          segments.push(inner);
        }
      } else {
        segments.push({ type: 'param', value: val });
      }
    }
  }

  return new SqlFragment(segments);
}

/**
 * Safely quotes one or more SQL identifier parts (e.g., `sql.ident('orders')` or `sql.ident('o', 'tenant_id')`).
 * @param {...string} parts
 * @returns {SqlFragment}
 */
sql.ident = function ident(...parts) {
  if (parts.length === 0) {
    throw new TypeError('sql.ident() requires at least one identifier name');
  }
  const normalized = [];
  for (const part of parts) {
    if (typeof part !== 'string' || part.length === 0) {
      throw new TypeError('sql.ident() parts must be non-empty strings');
    }
    normalized.push(part);
  }
  return new SqlFragment([{ type: 'ident', parts: normalized }]);
};

/**
 * Inserts a trusted raw SQL fragment (never pass untrusted user input here!).
 * @param {string} text
 * @returns {SqlFragment}
 */
sql.raw = function raw(text) {
  if (typeof text !== 'string') {
    throw new TypeError('sql.raw() requires a string argument');
  }
  return new SqlFragment(text.length > 0 ? [{ type: 'raw', text }] : []);
};

/**
 * Joins an array of values or SqlFragments with a separator (default `', '`).
 * Non-fragment items are safely bound as parameters.
 * @param {readonly unknown[]} items
 * @param {string | SqlFragment} [separator=', ']
 * @returns {SqlFragment}
 */
sql.join = function join(items, separator = ', ') {
  if (!Array.isArray(items)) {
    throw new TypeError('sql.join() requires an array');
  }
  if (!isSqlFragment(separator) && typeof separator !== 'string') {
    throw new TypeError('sql.join() separator must be a string or SqlFragment');
  }
  /** @type {readonly SqlSegment[]} */
  const sepSegments = isSqlFragment(separator)
    ? separator.segments
    : separator.length > 0
      ? [{ type: 'raw', text: separator }]
      : [];

  /** @type {SqlSegment[]} */
  const segments = [];
  for (let i = 0; i < items.length; i += 1) {
    if (i > 0) {
      for (const s of sepSegments) segments.push(s);
    }
    const item = items[i];
    if (isSqlFragment(item)) {
      for (const s of item.segments) segments.push(s);
    } else {
      segments.push({ type: 'param', value: item });
    }
  }
  return new SqlFragment(segments);
};

/** Empty SQL fragment constant. */
sql.empty = new SqlFragment([]);
