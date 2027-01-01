// @ts-check
/**
 * Browser-safe schema descriptor utilities for `@nulweld/devtools` API Explorer.
 * Consumes JSON descriptors produced by `@nulweld/schema`'s `describeSchema()`
 * to generate example payloads, human-readable type signatures, and live client-side validation.
 * Zero external dependencies. Zero `node:*` imports.
 */

const EMAIL_RE =
  /^[a-zA-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)+$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ISO_DATETIME_RE =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;
const DEFAULT_URL_PROTOCOLS = Object.freeze(['http:', 'https:']);
const HIERARCHICAL_URL_PROTOCOLS = new Set(['http:', 'https:', 'ws:', 'wss:', 'ftp:']);
const URL_UNSAFE_CHARS_RE = /[\s\x00-\x1f\x7f]/;
const URL_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/**
 * Cycle-safe recursive scan of arbitrary JS values for prototype-pollution keys
 * (`__proto__`, `constructor`, `prototype`), recording `forbidden_key` issues with exact paths.
 * Uses an explicit stack + `WeakSet` so cyclic graphs and deeply nested payloads never overflow.
 *
 * @param {any} val
 * @param {string[]} path
 * @param {Array<{ path: string[], code: string, message: string }>} issues
 * @param {WeakSet<object>} [seen]
 */
function scanForbiddenKeys(val, path, issues, seen = new WeakSet()) {
  if (val === null || val === undefined || typeof val !== 'object') return;
  /** @type {Array<{ node: any, curPath: string[] }>} */
  const stack = [{ node: val, curPath: path }];
  while (stack.length > 0) {
    const { node, curPath } = /** @type {{ node: any, curPath: string[] }} */ (stack.pop());
    if (node === null || node === undefined || typeof node !== 'object') continue;
    if (seen.has(node)) continue;
    seen.add(node);

    for (const fk of FORBIDDEN_KEYS) {
      if (Object.prototype.hasOwnProperty.call(node, fk)) {
        issues.push({
          path: [...curPath, fk],
          code: 'forbidden_key',
          message: `Forbidden key "${fk}" is not allowed`,
        });
      }
    }

    if (
      node instanceof Date ||
      node instanceof RegExp ||
      ArrayBuffer.isView(node) ||
      node instanceof ArrayBuffer
    ) {
      continue;
    }

    if (Array.isArray(node)) {
      for (let i = node.length - 1; i >= 0; i--) {
        const item = node[i];
        if (item !== null && item !== undefined && typeof item === 'object') {
          stack.push({ node: item, curPath: [...curPath, String(i)] });
        }
      }
      continue;
    }

    const keys = Object.keys(node);
    for (let i = keys.length - 1; i >= 0; i--) {
      const k = keys[i];
      if (FORBIDDEN_KEYS.has(k)) continue;
      const child = node[k];
      if (child !== null && child !== undefined && typeof child === 'object') {
        stack.push({ node: child, curPath: [...curPath, k] });
      }
    }
  }
}

/**
 * Validate a URL string with safe protocol enforcement matching `@nulweld/schema` `isValidUrl()`
 * (defaults to `http:` and `https:`, blocking `javascript:`, `vbscript:`, `data:`, `file:`,
 * whitespace/control chars, missing `//` on hierarchical schemes, and backslashes in authority).
 * @param {string} val
 * @param {readonly string[] | undefined} protocols
 * @returns {boolean}
 */
function isSafeUrlString(val, protocols) {
  if (typeof val !== 'string' || val.length === 0 || URL_UNSAFE_CHARS_RE.test(val)) {
    return false;
  }
  const allowedProtocols =
    Array.isArray(protocols) && protocols.length > 0
      ? protocols.map((p) => {
          const lower = String(p).trim().toLowerCase();
          return lower.endsWith(':') ? lower : `${lower}:`;
        })
      : DEFAULT_URL_PROTOCOLS;
  if (!URL_SCHEME_RE.test(val)) {
    return false;
  }
  const colonIdx = val.indexOf(':');
  if (colonIdx <= 0) {
    return false;
  }
  const rawScheme = val.slice(0, colonIdx + 1).toLowerCase();
  const afterScheme = val.slice(colonIdx + 1);
  if (HIERARCHICAL_URL_PROTOCOLS.has(rawScheme)) {
    if (!afterScheme.startsWith('//')) {
      return false;
    }
    const rest = afterScheme.slice(2);
    const authEnd = rest.search(/[/?#]/);
    const authority = authEnd === -1 ? rest : rest.slice(0, authEnd);
    if (authority.length === 0 || authority.includes('\\')) {
      return false;
    }
  } else if (afterScheme.startsWith('//')) {
    const rest = afterScheme.slice(2);
    const authEnd = rest.search(/[/?#]/);
    const authority = authEnd === -1 ? rest : rest.slice(0, authEnd);
    if (authority.includes('\\')) {
      return false;
    }
  }

  let parsed;
  try {
    parsed = new URL(val);
  } catch {
    return false;
  }
  const proto = parsed.protocol.toLowerCase();
  if (!allowedProtocols.includes(proto)) return false;
  if (HIERARCHICAL_URL_PROTOCOLS.has(proto) && !parsed.hostname) return false;
  return true;
}

/**
 * Advance past a balanced `(...)` regex constraint starting at `str[startIdx] === '('`.
 * @param {string} str
 * @param {number} startIdx
 * @returns {number}
 */
function skipBalancedParens(str, startIdx) {
  if (str[startIdx] !== '(') return startIdx;
  let depth = 0;
  let escaped = false;
  for (let i = startIdx; i < str.length; i++) {
    const ch = str[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === '\\') {
      escaped = true;
      continue;
    }
    if (ch === '(') depth += 1;
    else if (ch === ')') {
      depth -= 1;
      if (depth === 0) return i + 1;
    }
  }
  return startIdx;
}

/**
 * Extract `:param` (including optional `:param?` / `:param(...)?`) and `*wildcard` segment descriptors from a route path.
 * @param {string} fullPath
 * @returns {Array<{ name: string, optional: boolean, wildcard: boolean }>}
 */
export function extractPathParams(fullPath) {
  if (typeof fullPath !== 'string' || !fullPath) return [];
  /** @type {Array<{ name: string, optional: boolean, wildcard: boolean }>} */
  const out = [];
  const seen = new Set();
  for (const seg of fullPath.split('/')) {
    if (!seg) continue;
    if (seg.startsWith(':')) {
      const m = /^:([A-Za-z0-9_$]+)/.exec(seg);
      if (m && !seen.has(m[1])) {
        let pos = m[0].length;
        if (seg[pos] === '(') {
          pos = skipBalancedParens(seg, pos);
        }
        let isOptional = false;
        if (seg[pos] === '?') {
          isOptional = true;
          pos += 1;
        }
        const suffix = seg.slice(pos).replace(/\\:/g, ':');
        seen.add(m[1]);
        out.push({ name: m[1], optional: isOptional && !suffix, wildcard: false });
      }
    } else if (seg.startsWith('*')) {
      const m = /^\*([A-Za-z0-9_$]*)/.exec(seg);
      const name = m && m[1] ? m[1] : 'wildcard';
      let pos = m ? m[0].length : 1;
      if (seg[pos] === '(') {
        pos = skipBalancedParens(seg, pos);
      }
      let isOptional = false;
      if (seg[pos] === '?') {
        isOptional = true;
        pos += 1;
      }
      const suffix = seg.slice(pos).replace(/\\:/g, ':');
      if (name && !seen.has(name)) {
        seen.add(name);
        out.push({ name, optional: isOptional && !suffix, wildcard: true });
      }
    }
  }
  return out;
}

/**
 * Extract `:param` and `*wildcard` segment names from a route path.
 * @param {string} fullPath
 * @returns {string[]}
 */
export function extractPathParamNames(fullPath) {
  return extractPathParams(fullPath).map((p) => p.name);
}

/**
 * Format a compact human-readable type label from a `describeSchema()` descriptor.
 * @param {any} desc
 * @returns {string}
 */
export function formatSchemaType(desc) {
  if (!desc || typeof desc !== 'object') return 'any';
  const kind = String(desc.kind || desc.type || 'unknown');
  let base = kind;

  if (kind === 'string') {
    const c = desc.constraints || {};
    /** @type {string[]} */
    const hints = [];
    if (c.format) hints.push(String(c.format));
    if (typeof c.length === 'number') hints.push(`len=${c.length}`);
    else {
      if (typeof c.minLength === 'number') hints.push(`min=${c.minLength}`);
      if (typeof c.maxLength === 'number') hints.push(`max=${c.maxLength}`);
    }
    base = hints.length > 0 ? `string (${hints.join(', ')})` : 'string';
  } else if (kind === 'number') {
    const c = desc.constraints || {};
    /** @type {string[]} */
    const hints = [];
    if (c.integer) hints.push('int');
    if (typeof c.min === 'number') hints.push(`>=${c.min}`);
    if (typeof c.exclusiveMin === 'number') hints.push(`>${c.exclusiveMin}`);
    if (typeof c.max === 'number') hints.push(`<=${c.max}`);
    if (typeof c.exclusiveMax === 'number') hints.push(`<${c.exclusiveMax}`);
    base = hints.length > 0 ? `number (${hints.join(', ')})` : 'number';
  } else if (kind === 'enum') {
    const vals = Array.isArray(desc.values) ? desc.values : [];
    const preview = vals.slice(0, 4).map((v) => JSON.stringify(v)).join(' | ');
    base = vals.length > 4 ? `enum(${preview} | ...)` : `enum(${preview})`;
  } else if (kind === 'literal') {
    base = `literal(${JSON.stringify(desc.value)})`;
  } else if (kind === 'array') {
    base = `Array<${formatSchemaType(desc.item)}>`;
  } else if (kind === 'object') {
    const keys = desc.fields && typeof desc.fields === 'object' ? Object.keys(desc.fields) : [];
    base = keys.length > 0 ? `object { ${keys.slice(0, 3).join(', ')}${keys.length > 3 ? ', ...' : ''} }` : 'object';
  } else if (kind === 'record') {
    base = `Record<${formatSchemaType(desc.key)}, ${formatSchemaType(desc.value)}>`;
  } else if (kind === 'union' || kind === 'discriminatedUnion') {
    const opts = Array.isArray(desc.options) ? desc.options : [];
    base = opts.slice(0, 3).map(formatSchemaType).join(' | ') || kind;
  } else if (kind === 'tuple') {
    const items = Array.isArray(desc.items) ? desc.items : [];
    base = `[${items.map(formatSchemaType).join(', ')}]`;
  } else if (kind === 'standard-schema') {
    base = `standard(${desc.vendor || 'schema'})`;
  }

  if (desc.nullable) base += ' | null';
  if (desc.optional) base += '?';
  return base;
}

/**
 * Generate a smart example/skeleton JS value from a `describeSchema()` descriptor.
 * @param {any} desc
 * @param {number} [depth=0]
 * @returns {any}
 */
export function buildExampleValue(desc, depth = 0) {
  if (!desc || typeof desc !== 'object' || depth > 6) return null;
  if ('example' in desc && desc.example !== undefined) return desc.example;
  if (desc.hasDefault && 'default' in desc && desc.default !== undefined) return desc.default;

  const kind = String(desc.kind || desc.type || 'unknown');
  switch (kind) {
    case 'string': {
      const fmt = desc.constraints?.format;
      if (fmt === 'uuid') return '01950a10-0000-7000-8000-000000000001';
      if (fmt === 'email') return 'developer@nulweld.dev';
      if (fmt === 'uri' || fmt === 'url') return 'https://example.com';
      if (fmt === 'date-time') return new Date().toISOString();
      if (typeof desc.constraints?.startsWith === 'string') return `${desc.constraints.startsWith}sample`;
      const minLen = typeof desc.constraints?.minLength === 'number' ? desc.constraints.minLength : 0;
      const sample = 'example';
      return minLen > sample.length ? sample.padEnd(minLen, 'x') : sample;
    }
    case 'number':
    case 'integer': {
      const c = desc.constraints || {};
      if (typeof c.min === 'number') return c.min;
      if (typeof c.exclusiveMin === 'number') return c.exclusiveMin + 1;
      return c.integer ? 1 : 0;
    }
    case 'bigint':
      return '1';
    case 'boolean':
      return true;
    case 'date':
      return new Date().toISOString();
    case 'literal':
      return desc.value;
    case 'enum':
      return Array.isArray(desc.values) && desc.values.length > 0 ? desc.values[0] : '';
    case 'array': {
      const itemExample = buildExampleValue(desc.item, depth + 1);
      return itemExample === undefined ? [] : [itemExample];
    }
    case 'tuple': {
      const items = Array.isArray(desc.items) ? desc.items : [];
      return items.map((it) => buildExampleValue(it, depth + 1));
    }
    case 'object': {
      /** @type {Record<string, any>} */
      const obj = {};
      const fields = desc.fields && typeof desc.fields === 'object' ? desc.fields : {};
      for (const [key, fieldDesc] of Object.entries(fields)) {
        if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
        // Include required fields and fields with defaults/examples
        if (!fieldDesc?.optional || fieldDesc?.hasDefault || 'example' in (fieldDesc || {})) {
          obj[key] = buildExampleValue(fieldDesc, depth + 1);
        }
      }
      return obj;
    }
    case 'record':
      return { key: buildExampleValue(desc.value, depth + 1) };
    case 'union':
    case 'discriminatedUnion':
      return Array.isArray(desc.options) && desc.options.length > 0
        ? buildExampleValue(desc.options[0], depth + 1)
        : null;
    case 'intersection': {
      const left = buildExampleValue(desc.left, depth + 1);
      const right = buildExampleValue(desc.right, depth + 1);
      if (left && typeof left === 'object' && right && typeof right === 'object') {
        return { ...left, ...right };
      }
      return left ?? right;
    }
    default:
      return null;
  }
}

/**
 * Coerce a raw UI input string according to a field's `describeSchema()` descriptor.
 * @param {any} rawValue
 * @param {any} desc
 * @returns {any}
 */
export function coerceFormInput(rawValue, desc) {
  if (rawValue === undefined) return undefined;
  if (rawValue === null) return null;

  const kind = String(desc?.kind || desc?.type || 'string');
  if (typeof rawValue === 'string') {
    const trimmed = rawValue.trim();
    if (trimmed === '') {
      if (desc?.optional) return undefined;
      if (desc?.nullable) return null;
      return kind === 'string' ? '' : undefined;
    }
    if (kind === 'number' || kind === 'integer') {
      const num = Number(trimmed);
      return Number.isFinite(num) ? num : rawValue;
    }
    if (kind === 'boolean') {
      if (trimmed.toLowerCase() === 'true' || trimmed === '1') return true;
      if (trimmed.toLowerCase() === 'false' || trimmed === '0') return false;
      return rawValue;
    }
    if (kind === 'object' || kind === 'array' || kind === 'record' || kind === 'tuple') {
      try {
        return JSON.parse(rawValue);
      } catch {
        return rawValue;
      }
    }
    if (kind === 'enum' && Array.isArray(desc?.values)) {
      if (desc.values.includes(rawValue)) return rawValue;
      const asNum = Number(trimmed);
      if (!Number.isNaN(asNum) && desc.values.includes(asNum)) return asNum;
    }
    return rawValue;
  }
  return rawValue;
}

/**
 * Validate a JS value client-side against a serialized `describeSchema()` descriptor.
 * Mirrors `@nulweld/schema` constraints (required, nullable, string formats/lengths/regex,
 * number int/min/max/multipleOf, enums, literals, arrays, nested objects, unions).
 *
 * @param {any} desc
 * @param {any} value
 * @param {string[]} [path=[]]
 * @returns {{ ok: boolean, issues: Array<{ path: string[], code: string, message: string }> }}
 */
export function validateDescriptorValue(desc, value, path = []) {
  /** @type {Array<{ path: string[], code: string, message: string }>} */
  const issues = [];
  if (!desc || typeof desc !== 'object') {
    scanForbiddenKeys(value, path, issues);
    return { ok: issues.length === 0, issues };
  }

  if (value === undefined) {
    if (desc.optional || desc.hasDefault || desc.kind === 'void' || desc.kind === 'any' || desc.kind === 'unknown') {
      return { ok: true, issues };
    }
    issues.push({ path, code: 'required', message: 'Field is required' });
    return { ok: false, issues };
  }

  if (value === null) {
    if (desc.nullable || desc.kind === 'any' || desc.kind === 'unknown' || (desc.kind === 'literal' && desc.value === null)) {
      return { ok: true, issues };
    }
    issues.push({ path, code: 'invalid_type', message: 'Value cannot be null' });
    return { ok: false, issues };
  }

  const kind = String(desc.kind || desc.type || 'unknown');
  const c = desc.constraints || {};

  switch (kind) {
    case 'any':
    case 'unknown':
    case 'standard-schema':
      scanForbiddenKeys(value, path, issues);
      break;

    case 'void':
      issues.push({ path, code: 'invalid_type', message: 'Expected undefined' });
      break;

    case 'string': {
      const str = desc.coerce && typeof value !== 'string' ? String(value) : value;
      if (typeof str !== 'string') {
        issues.push({ path, code: 'invalid_type', message: 'Expected a string' });
        break;
      }
      if (typeof c.length === 'number' && str.length !== c.length) {
        issues.push({ path, code: 'invalid_length', message: `Must be exactly ${c.length} characters` });
      } else {
        if (typeof c.minLength === 'number' && str.length < c.minLength) {
          issues.push({ path, code: 'too_small', message: `Must be at least ${c.minLength} characters` });
        }
        if (typeof c.maxLength === 'number' && str.length > c.maxLength) {
          issues.push({ path, code: 'too_big', message: `Must be at most ${c.maxLength} characters` });
        }
      }
      if (c.format === 'email' && !EMAIL_RE.test(str)) {
        issues.push({ path, code: 'invalid_string', message: 'Must be a valid email address' });
      } else if (c.format === 'uuid' && !UUID_RE.test(str)) {
        issues.push({ path, code: 'invalid_string', message: 'Must be a valid UUID' });
      } else if (c.format === 'uri' || c.format === 'url') {
        if (!isSafeUrlString(str, c.protocols)) {
          issues.push({ path, code: 'invalid_string', message: 'Must be a valid URL (http/https)' });
        }
      } else if (c.format === 'date-time' && !ISO_DATETIME_RE.test(str)) {
        issues.push({ path, code: 'invalid_string', message: 'Must be an ISO 8601 date-time string' });
      }
      if (typeof c.startsWith === 'string' && !str.startsWith(c.startsWith)) {
        issues.push({ path, code: 'invalid_string', message: `Must start with "${c.startsWith}"` });
      }
      if (typeof c.endsWith === 'string' && !str.endsWith(c.endsWith)) {
        issues.push({ path, code: 'invalid_string', message: `Must end with "${c.endsWith}"` });
      }
      if (typeof c.pattern === 'string') {
        let re = null;
        const baseFlags = typeof c.patternFlags === 'string' ? c.patternFlags.replace(/[gy]/g, '') : '';
        const hasUnicodeFlag = baseFlags.includes('u') || baseFlags.includes('v');
        const needsUnicode = /\\[pP]\{/.test(c.pattern) && !hasUnicodeFlag;
        try {
          re = new RegExp(c.pattern, needsUnicode ? `${baseFlags}u` : baseFlags);
        } catch {
          if (!hasUnicodeFlag) {
            try {
              re = new RegExp(c.pattern, needsUnicode ? baseFlags : `${baseFlags}u`);
            } catch {
              re = null;
            }
          }
        }
        if (re && !re.test(str)) {
          issues.push({ path, code: 'invalid_string', message: `Does not match pattern /${c.pattern}/` });
        }
      }
      break;
    }

    case 'number':
    case 'integer': {
      let num = value;
      if (desc.coerce && typeof value === 'string' && value.trim() !== '') {
        num = Number(value.trim());
      }
      if (typeof num !== 'number' || !Number.isFinite(num)) {
        issues.push({ path, code: 'invalid_type', message: 'Expected a valid finite number' });
        break;
      }
      if ((c.integer || kind === 'integer') && !Number.isInteger(num)) {
        issues.push({ path, code: 'invalid_type', message: 'Must be an integer' });
      }
      if (c.finite && !Number.isFinite(num)) {
        issues.push({ path, code: 'not_finite', message: 'Must be a finite number' });
      }
      if (typeof c.min === 'number' && num < c.min) {
        issues.push({ path, code: 'too_small', message: `Must be >= ${c.min}` });
      }
      if (typeof c.exclusiveMin === 'number' && !(num > c.exclusiveMin)) {
        issues.push({ path, code: 'too_small', message: `Must be > ${c.exclusiveMin}` });
      }
      if (typeof c.max === 'number' && num > c.max) {
        issues.push({ path, code: 'too_big', message: `Must be <= ${c.max}` });
      }
      if (typeof c.exclusiveMax === 'number' && !(num < c.exclusiveMax)) {
        issues.push({ path, code: 'too_big', message: `Must be < ${c.exclusiveMax}` });
      }
      if (typeof c.multipleOf === 'number' && c.multipleOf > 0) {
        const rem = Math.abs(num % c.multipleOf);
        const eps = 1e-9;
        if (rem > eps && Math.abs(rem - c.multipleOf) > eps) {
          issues.push({ path, code: 'not_multiple_of', message: `Must be a multiple of ${c.multipleOf}` });
        }
      }
      break;
    }

    case 'bigint': {
      if (typeof value === 'bigint') break;
      if (typeof value === 'string' && /^-?\d+$/.test(value.trim())) break;
      if (typeof value === 'number' && Number.isInteger(value)) break;
      issues.push({ path, code: 'invalid_type', message: 'Expected an integer/bigint' });
      break;
    }

    case 'boolean': {
      if (typeof value === 'boolean') break;
      if (desc.coerce && typeof value === 'string') {
        const low = value.trim().toLowerCase();
        if (['true', 'false', '1', '0', 'yes', 'no', 'on', 'off'].includes(low)) break;
      }
      issues.push({ path, code: 'invalid_type', message: 'Expected a boolean' });
      break;
    }

    case 'date': {
      const dt = value instanceof Date ? value : new Date(value);
      if (Number.isNaN(dt.getTime())) {
        issues.push({ path, code: 'invalid_date', message: 'Expected a valid date' });
      }
      break;
    }

    case 'literal': {
      if (value !== desc.value) {
        issues.push({ path, code: 'invalid_literal', message: `Expected literal ${JSON.stringify(desc.value)}` });
      }
      break;
    }

    case 'enum': {
      const vals = Array.isArray(desc.values) ? desc.values : [];
      if (!vals.includes(value)) {
        issues.push({ path, code: 'invalid_enum_value', message: `Expected one of: ${vals.join(', ')}` });
      }
      break;
    }

    case 'array': {
      if (!Array.isArray(value)) {
        issues.push({ path, code: 'invalid_type', message: 'Expected an array' });
        break;
      }
      if (typeof c.minItems === 'number' && value.length < c.minItems) {
        issues.push({ path, code: 'too_small', message: `Must contain at least ${c.minItems} item(s)` });
      }
      if (typeof c.maxItems === 'number' && value.length > c.maxItems) {
        issues.push({ path, code: 'too_big', message: `Must contain at most ${c.maxItems} item(s)` });
      }
      if (desc.item) {
        for (let i = 0; i < value.length; i++) {
          const itemRes = validateDescriptorValue(desc.item, value[i], [...path, String(i)]);
          if (!itemRes.ok) issues.push(...itemRes.issues);
        }
      } else {
        scanForbiddenKeys(value, path, issues);
      }
      break;
    }

    case 'tuple': {
      if (!Array.isArray(value)) {
        issues.push({ path, code: 'invalid_type', message: 'Expected a tuple array' });
        break;
      }
      const items = Array.isArray(desc.items) ? desc.items : [];
      if (value.length < items.length) {
        issues.push({ path, code: 'too_small', message: `Expected at least ${items.length} elements` });
      }
      if (!desc.rest && value.length > items.length) {
        issues.push({ path, code: 'too_big', message: `Expected at most ${items.length} elements` });
      }
      const fixed = Math.min(value.length, items.length);
      for (let i = 0; i < fixed; i++) {
        const res = validateDescriptorValue(items[i], value[i], [...path, String(i)]);
        if (!res.ok) issues.push(...res.issues);
      }
      if (desc.rest && value.length > items.length) {
        for (let i = items.length; i < value.length; i++) {
          if (typeof desc.rest === 'object') {
            const res = validateDescriptorValue(desc.rest, value[i], [...path, String(i)]);
            if (!res.ok) issues.push(...res.issues);
          } else {
            scanForbiddenKeys(value[i], [...path, String(i)], issues);
          }
        }
      }
      break;
    }

    case 'object': {
      if (typeof value !== 'object' || Array.isArray(value)) {
        issues.push({ path, code: 'invalid_type', message: 'Expected a JSON object' });
        break;
      }
      for (const k of Object.keys(value)) {
        if (FORBIDDEN_KEYS.has(k)) {
          issues.push({ path: [...path, k], code: 'forbidden_key', message: `Forbidden key "${k}" is not allowed` });
        }
      }
      const fields = desc.fields && typeof desc.fields === 'object' ? desc.fields : {};
      for (const [key, fieldDesc] of Object.entries(fields)) {
        if (FORBIDDEN_KEYS.has(key)) continue;
        const hasKey = Object.prototype.hasOwnProperty.call(value, key);
        const fieldRes = validateDescriptorValue(fieldDesc, hasKey ? value[key] : undefined, [...path, key]);
        if (!fieldRes.ok) issues.push(...fieldRes.issues);
      }
      const extraKeys = Object.keys(value).filter(
        (k) => !FORBIDDEN_KEYS.has(k) && !Object.prototype.hasOwnProperty.call(fields, k)
      );
      if (desc.unknownKeys === 'strict') {
        if (extraKeys.length > 0) {
          issues.push({ path, code: 'unrecognized_keys', message: `Unrecognized key(s): ${extraKeys.join(', ')}` });
        }
      }
      for (const extraKey of extraKeys) {
        scanForbiddenKeys(value[extraKey], [...path, extraKey], issues);
      }
      break;
    }

    case 'record': {
      if (typeof value !== 'object' || Array.isArray(value)) {
        issues.push({ path, code: 'invalid_type', message: 'Expected a record object' });
        break;
      }
      for (const [k, v] of Object.entries(value)) {
        if (FORBIDDEN_KEYS.has(k)) {
          issues.push({ path: [...path, k], code: 'forbidden_key', message: `Forbidden key "${k}" is not allowed` });
          continue;
        }
        if (desc.value) {
          const res = validateDescriptorValue(desc.value, v, [...path, k]);
          if (!res.ok) issues.push(...res.issues);
        } else {
          scanForbiddenKeys(v, [...path, k], issues);
        }
      }
      break;
    }

    case 'union':
    case 'discriminatedUnion': {
      /** @type {Array<{ path: string[], code: string, message: string }>} */
      const fkIssues = [];
      scanForbiddenKeys(value, path, fkIssues);
      if (fkIssues.length > 0) {
        issues.push(...fkIssues);
        break;
      }
      const opts = Array.isArray(desc.options) ? desc.options : [];
      const anyOk = opts.some((opt) => validateDescriptorValue(opt, value, path).ok);
      if (!anyOk && opts.length > 0) {
        issues.push({ path, code: 'invalid_union', message: 'Value does not match any allowed union variant' });
      }
      break;
    }

    case 'intersection': {
      if (desc.left) {
        const lRes = validateDescriptorValue(desc.left, value, path);
        if (!lRes.ok) issues.push(...lRes.issues);
      }
      if (desc.right) {
        const rRes = validateDescriptorValue(desc.right, value, path);
        if (!rRes.ok) issues.push(...rRes.issues);
      }
      break;
    }

    default:
      scanForbiddenKeys(value, path, issues);
      break;
  }

  return { ok: issues.length === 0, issues };
}
