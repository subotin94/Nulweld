// @ts-check
import { s } from '../schema/index.js';

const DECIMAL_STRING_RE = /^[+-]?(?:\d+(?:\.\d+)?|\.\d+)$/;

/**
 * Expands a finite numeric string in scientific notation (e.g. `1e-7`, `1.5e21`) into plain decimal digits.
 * @param {string} str
 * @returns {string}
 */
function expandDecimalNotation(str) {
  const m = /^([+-]?)(\d+)(?:\.(\d+))?[eE]([+-]?\d+)$/.exec(str);
  if (!m) return str;
  const sign = m[1];
  const intPart = m[2];
  const fracPart = m[3] || '';
  const exp = Number.parseInt(m[4], 10);
  const digits = intPart + fracPart;
  const pointPos = intPart.length + exp;
  if (pointPos <= 0) {
    return `${sign}0.${'0'.repeat(-pointPos)}${digits}`;
  }
  if (pointPos >= digits.length) {
    return `${sign}${digits}${'0'.repeat(pointPos - digits.length)}`;
  }
  return `${sign}${digits.slice(0, pointPos)}.${digits.slice(pointPos)}`;
}

/**
 * Checks whether a numeric string or finite number fits optional SQL `DECIMAL(precision, scale)` bounds.
 * @param {string | number} val
 * @param {number | undefined} precision
 * @param {number | undefined} scale
 * @returns {boolean}
 */
function fitsDecimalBounds(val, precision, scale) {
  const hasPrecision = typeof precision === 'number' && Number.isInteger(precision) && precision > 0;
  const hasScale = typeof scale === 'number' && Number.isInteger(scale) && scale >= 0;
  if (!hasPrecision && !hasScale) return true;

  let rawStr;
  if (typeof val === 'number') {
    if (!Number.isFinite(val)) return false;
    rawStr = expandDecimalNotation(String(val));
  } else {
    rawStr = val.trim();
    if (!DECIMAL_STRING_RE.test(rawStr)) return false;
  }

  const unsigned = rawStr.replace(/^[+-]/, '');
  const [intRaw, fracRaw = ''] = unsigned.split('.');
  const intDigits = intRaw.replace(/^0+/, '').length;
  const fracDigits = fracRaw.replace(/0+$/, '').length;

  if (hasScale && fracDigits > scale) return false;
  if (hasPrecision) {
    const maxIntDigits = hasScale ? precision - scale : precision;
    if (maxIntDigits >= 0 && intDigits > maxIntDigits) return false;
    if (intDigits + fracDigits > precision) return false;
  }
  return true;
}

/**
 * Converts an ORM ColumnDef into a @nulweld/schema validator.
 * @param {any} colDef
 */
function columnToSchemaField(colDef) {
  let field;
  switch (colDef.kind) {
    case 'uuid':
      field = s.string().uuid();
      break;
    case 'int':
      field = s.number().int();
      break;
    case 'bigint':
      field = s.bigint();
      break;
    case 'float':
      field = s.number().finite();
      break;
    case 'decimal': {
      // Decimals are represented as exact numeric strings or finite numbers fitting precision/scale
      let decStr = s.string().regex(DECIMAL_STRING_RE, 'Expected a valid decimal number string');
      let decNum = s.number().finite();
      const hasPrecision = typeof colDef.precision === 'number' && Number.isInteger(colDef.precision) && colDef.precision > 0;
      const hasScale = typeof colDef.scale === 'number' && Number.isInteger(colDef.scale) && colDef.scale >= 0;
      if (hasPrecision || hasScale) {
        const msg = hasPrecision && hasScale
          ? `Expected decimal fitting precision ${colDef.precision} and scale ${colDef.scale}`
          : hasPrecision
            ? `Expected decimal with at most ${colDef.precision} digits`
            : `Expected decimal with at most ${colDef.scale} fractional digits`;
        const boundCheck = (v) => fitsDecimalBounds(v, colDef.precision, colDef.scale);
        decStr = decStr.refine(boundCheck, msg);
        decNum = decNum.refine(boundCheck, msg);
      }
      field = s.union([decStr, decNum]);
      break;
    }
    case 'varchar':
      field = colDef.length ? s.string().max(colDef.length) : s.string();
      break;
    case 'text':
      field = s.string();
      break;
    case 'boolean':
      field = s.boolean();
      break;
    case 'json':
      field = s.unknown();
      break;
    case 'blob':
      field = s.unknown();
      break;
    case 'date':
    case 'datetime':
    case 'timestamp':
      field = s.coerce.date();
      break;
    case 'enum':
      field = s.enum(colDef.enumValues && colDef.enumValues.length > 0 ? colDef.enumValues : ['']);
      break;
    default:
      field = s.unknown();
      break;
  }

  if (colDef.nullable) {
    field = field.nullable();
  }
  if (colDef.hasDefault && colDef.defaultValue !== undefined && typeof colDef.defaultValue !== 'function') {
    field = field.default(colDef.defaultValue);
  }
  if (colDef.comment && typeof field.describe === 'function') {
    field = field.describe(colDef.comment);
  }
  return field;
}

/**
 * Converts an EntityMetadata object into a @nulweld/schema ObjectSchema.
 * Supports chaining `.pick(...)`, `.omit(...)`, `.partial()`, `.extend(...)`, etc.
 *
 * @param {any} entityMeta
 * @param {{ includeHidden?: boolean }} [options]
 */
export function entityToSchema(entityMeta, options = {}) {
  const columns = entityMeta.getColumns();
  /** @type {Record<string, any>} */
  const shape = {};
  for (const colDef of columns) {
    if (!options.includeHidden && colDef.select === false) {
      continue;
    }
    shape[colDef.propertyName] = columnToSchemaField(colDef);
  }
  return s.object(shape);
}
