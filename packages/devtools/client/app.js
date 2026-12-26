// @ts-check
/**
 * `@nulweld/devtools` — Nulweld UI Fluent Light/Dark Interactive Developer Portal.
 *
 * Three built-in views:
 * 1. API Explorer (Module -> Controller -> Route sidebar, Global Auth bar, Schema-driven Try-It-Out,
 *    Response & Latency Inspector, Copyable `@nulweld/http` / `fetch` / `curl` snippets)
 * 2. ORM Entity & Relation Graph (SVG ER diagram with 1:1/N:1/1:N/N:M edges, columns & flags, migrations)
 * 3. DI Module Inspector (SVG module graph, imports/exports, providers with scope badges, controllers)
 *
 * Security invariants:
 * - Zero `innerHTML` / `outerHTML` / `dangerouslySetInnerHTML` / `eval` / `new Function`.
 * - Every string from routes, schemas, ORM metadata, DI tokens, and responses is rendered strictly
 *   through `@nulweld/web` VDOM text nodes (DOM `createTextNode` / SSR `escapeHtml`).
 * - Pure browser-safe ESM (zero `node:*` imports, zero external CDN URLs).
 */

import {
  h,
  Fragment,
  createApp,
  useState,
  useEffect,
  useMemo,
  useRef,
} from '../../core/index.js';
import {
  nulweldUI,
  useTheme,
  applyThemeClass,
  RcNavbar,
  RcNavbarBrand,
  RcNavbarSpacer,
  RcNavbarActions,
  RcButton,
  RcBadge,
  RcCard,
  RcAlert,
  RcChip,
  RcSpinner,
  RcIcon,
  RcField,
  RcInput,
  RcTable,
} from '../../ui/index.js';
import {
  extractPathParamNames,
  formatSchemaType,
  buildExampleValue,
  coerceFormInput,
  validateDescriptorValue,
} from './schema-form.js';
import {
  buildResolvedUrl,
  generateNulweldHttpSnippet,
  generateFetchSnippet,
  generateCurlSnippet,
} from './snippets.js';
import {
  computeOrmGraphLayout,
  computeDiGraphLayout,
} from './graph-layout.js';

const AUTH_TOKEN_KEY = 'nulweld-devtools:auth-token';
const AUTH_HEADERS_KEY = 'nulweld-devtools:auth-headers';
const THEME_STORAGE_KEY = 'nulweld-devtools:theme';

/**
 * @param {string} key
 * @param {string} [fallback='']
 */
function safeSessionGet(key, fallback = '') {
  try {
    if (typeof sessionStorage !== 'undefined') {
      const v = sessionStorage.getItem(key);
      return v !== null ? v : fallback;
    }
  } catch {
    // ignore storage errors
  }
  return fallback;
}

/**
 * @param {string} key
 * @param {string} value
 */
function safeSessionSet(key, value) {
  try {
    if (typeof sessionStorage !== 'undefined') {
      if (value) sessionStorage.setItem(key, value);
      else sessionStorage.removeItem(key);
    }
  } catch {
    // ignore storage errors
  }
}

/**
 * @param {string} key
 * @param {string} [fallback='']
 */
function safeLocalGet(key, fallback = '') {
  try {
    if (typeof localStorage !== 'undefined') {
      const v = localStorage.getItem(key);
      return v !== null ? v : fallback;
    }
  } catch {
    // ignore
  }
  return fallback;
}

/**
 * @param {string} key
 * @param {string} value
 */
function safeLocalSet(key, value) {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(key, value);
    }
  } catch {
    // ignore
  }
}

/**
 * Strip any repeated leading `Bearer ` prefixes so `Authorization` never becomes `Bearer Bearer ...`.
 * @param {string} raw
 * @returns {string}
 */
export function normalizeBearerToken(raw) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed) return '';
  return trimmed.replace(/^(?:Bearer\s+)+/i, '').trim();
}

/**
 * Merge multiple header maps case-insensitively (later sources win, preventing duplicates like
 * `authorization` + `Authorization`).
 * @param {...(Record<string, string> | null | undefined)} sources
 * @returns {Record<string, string>}
 */
export function mergeHeadersCaseInsensitive(...sources) {
  /** @type {Map<string, { name: string, value: string }>} */
  const map = new Map();
  for (const src of sources) {
    if (!src || typeof src !== 'object') continue;
    for (const [rawKey, rawVal] of Object.entries(src)) {
      const name = String(rawKey || '').trim();
      if (!name || name === '__proto__' || name === 'constructor' || name === 'prototype') continue;
      if (rawVal === undefined || rawVal === null) continue;
      const value = String(rawVal).replace(/[\r\n\0]+/g, '').trim();
      if (!value) continue;
      map.set(name.toLowerCase(), { name, value });
    }
  }
  /** @type {Record<string, string>} */
  const out = {};
  for (const { name, value } of map.values()) {
    out[name] = value;
  }
  return out;
}

/**
 * Verify that a request target path/URL resolves to the exact same origin as `currentOrigin`
 * (blocks protocol-relative `//evil.example`, absolute cross-origin URLs, and non-HTTP schemes).
 * @param {string} targetUrl
 * @param {string} [currentOrigin]
 * @returns {boolean}
 */
export function isSameOriginTarget(targetUrl, currentOrigin) {
  const raw = String(targetUrl || '').trim();
  if (!raw || raw.startsWith('//') || /^[a-z][a-z0-9+.-]*:/i.test(raw) && !currentOrigin) {
    return false;
  }
  const base =
    currentOrigin ||
    (typeof window !== 'undefined' && window.location?.origin && window.location.origin !== 'null'
      ? window.location.origin
      : 'http://localhost');
  try {
    const resolved = new URL(raw, base);
    const expected = new URL(base);
    return resolved.origin === expected.origin && (resolved.protocol === 'http:' || resolved.protocol === 'https:');
  } catch {
    return false;
  }
}

/**
 * Parse custom headers text (JSON object or `Key: Value` per line).
 * @param {string} raw
 * @returns {Record<string, string>}
 */
function parseCustomHeaders(raw) {
  /** @type {Record<string, string>} */
  const out = {};
  const trimmed = String(raw || '').trim();
  if (!trimmed) return out;
  if (trimmed.startsWith('{')) {
    try {
      const obj = JSON.parse(trimmed);
      if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
        for (const [k, v] of Object.entries(obj)) {
          if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
          if (v !== undefined && v !== null && String(v) !== '') {
            out[k] = String(v);
          }
        }
        return out;
      }
    } catch {
      // fall through to line parser
    }
  }
  for (const line of trimmed.split(/\r?\n/)) {
    const idx = line.indexOf(':');
    if (idx <= 0) continue;
    const k = line.slice(0, idx).trim();
    const v = line.slice(idx + 1).trim();
    if (!k || k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
    if (v) out[k] = v;
  }
  return out;
}

/**
 * Copy text to clipboard gracefully in browser contexts.
 * @param {string} text
 * @returns {Promise<boolean>}
 */
async function copyToClipboard(text) {
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // ignore
  }
  return false;
}

/**
 * Format byte sizes concisely (`248 B`, `12.4 KB`).
 * @param {number} bytes
 */
function formatByteSize(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(2)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

/**
 * Map HTTP response status code to Nulweld UI status color.
 * @param {number} status
 * @returns {'success' | 'info' | 'warning' | 'danger' | 'default'}
 */
function statusToBadgeTone(status) {
  if (status >= 200 && status < 300) return 'success';
  if (status >= 300 && status < 400) return 'info';
  if (status >= 400 && status < 500) return 'warning';
  if (status >= 500) return 'danger';
  return 'default';
}

/**
 * Format ORM column SQL type nicely (e.g. `varchar(64)`, `decimal(12,2)`).
 * @param {any} col
 * @returns {string}
 */
function formatColumnType(col) {
  const kind = String(col?.kind || 'text');
  if (kind === 'varchar' && col.length) return `varchar(${col.length})`;
  if (kind === 'decimal' && col.precision !== null && col.precision !== undefined) {
    return `decimal(${col.precision},${col.scale ?? 0})`;
  }
  if (kind === 'enum' && Array.isArray(col.enumValues)) {
    return `enum(${col.enumValues.join('|')})`;
  }
  return kind;
}

/**
 * Read bootstrap config from `<meta name="nulweld-devtools-config">` in the HTML shell.
 */
export function readDomConfig() {
  const defaults = {
    title: 'Nulweld API Explorer',
    basePath: '/__devtools',
    manifestPath: '/__devtools/api/manifest.json',
    defaultTheme: 'default',
  };
  if (typeof document === 'undefined') return defaults;
  const meta = document.querySelector('meta[name="nulweld-devtools-config"]');
  const content = meta?.getAttribute('content');
  if (!content) return defaults;
  try {
    const parsed = JSON.parse(content);
    return {
      title: String(parsed?.title || defaults.title),
      basePath: String(parsed?.basePath || defaults.basePath),
      manifestPath: String(parsed?.manifestPath || defaults.manifestPath),
      defaultTheme: parsed?.defaultTheme === 'dark' ? 'dark' : 'default',
    };
  } catch {
    return defaults;
  }
}

// ============================================================================
// Reusable Small UI Components
// ============================================================================

/**
 * Color-coded HTTP Method Badge (`GET`, `POST`, `PUT`, `PATCH`, `DELETE`, `HEAD`, `OPTIONS`).
 * @param {{ method: string }} props
 */
function MethodBadge({ method }) {
  const upper = String(method || 'GET').toUpperCase();
  return h('span', { class: `dt-method dt-method-${upper}` }, upper);
}

/**
 * Global Auth / Bearer Token & Preset Persona Bar persisted in `sessionStorage`.
 * @param {{
 *   token: string,
 *   onTokenChange: (val: string) => void,
 *   customHeadersText: string,
 *   onCustomHeadersChange: (val: string) => void,
 *   personas: any[],
 * }} props
 */
function AuthBar({ token, onTokenChange, customHeadersText, onCustomHeadersChange, personas }) {
  const [showToken, setShowToken] = useState(false);
  const [showExtraHeaders, setShowExtraHeaders] = useState(false);

  const hasToken = Boolean(token && token.trim());
  const extraCount = Object.keys(parseCustomHeaders(customHeadersText)).length;

  return h(
    'div',
    { class: 'dt-auth-bar', role: 'region', 'aria-label': 'Global Authentication Bar' },
    h(
      'span',
      { class: 'dt-auth-label' },
      h(RcIcon, { name: 'shield', size: 'sm', status: hasToken ? 'success' : 'basic' }),
      'Bearer Token',
    ),
    h(
      'div',
      { class: 'dt-auth-input-wrap' },
      h(RcInput, {
        size: 'sm',
        type: showToken ? 'text' : 'password',
        value: token,
        placeholder: 'Paste JWT / Bearer token (persisted in sessionStorage)...',
        'aria-label': 'Global Bearer Token',
        onInput: (/** @type {any} */ e) => onTokenChange(e?.target?.value ?? ''),
      }),
      h(
        RcButton,
        {
          size: 'sm',
          variant: 'ghost',
          status: 'secondary',
          onClick: () => setShowToken((v) => !v),
        },
        showToken ? 'Hide' : 'Show',
      ),
      hasToken
        ? h(
            RcButton,
            {
              size: 'sm',
              variant: 'ghost',
              status: 'danger',
              onClick: () => onTokenChange(''),
            },
            'Clear',
          )
        : null,
    ),
    h(
      RcButton,
      {
        size: 'sm',
        variant: 'outline',
        status: 'secondary',
        onClick: () => setShowExtraHeaders((v) => !v),
      },
      extraCount > 0 ? `Headers (${extraCount})` : 'Global Headers',
    ),
    Array.isArray(personas) && personas.length > 0
      ? h(
          'div',
          { class: 'dt-personas' },
          h('span', { class: 'dt-muted' }, 'Personas:'),
          ...personas.map((p, idx) => {
            const normCur = normalizeBearerToken(token);
            const normPersona = normalizeBearerToken(p.token || '');
            const isActive = Boolean(normCur && normPersona && normCur === normPersona);
            return h(
              RcChip,
              {
                key: `${p.label}-${idx}`,
                size: 'sm',
                status: isActive ? 'primary' : 'default',
                selected: isActive,
                onClick: () => {
                  onTokenChange(p.token || '');
                  if (p.headers && Object.keys(p.headers).length > 0) {
                    onCustomHeadersChange(JSON.stringify(p.headers, null, 2));
                  } else {
                    onCustomHeadersChange('');
                  }
                },
              },
              p.label,
            );
          }),
        )
      : null,
    h(
      'div',
      { class: 'dt-auth-status' },
      h(
        RcBadge,
        { status: hasToken ? 'success' : 'default', size: 'sm' },
        hasToken ? 'Bearer Active' : 'No Auth Token',
      ),
    ),
    showExtraHeaders
      ? h(
          'div',
          { style: { width: '100%', paddingTop: '0.35rem' } },
          h(
            RcField,
            {
              label: 'Global Custom Headers (JSON object or Key: Value lines, stored in sessionStorage)',
              hint: 'Sent with every Try-It-Out request and reflected in code snippets.',
            },
            h('textarea', {
              class: 'dt-code-editor',
              style: { minHeight: '4.5rem' },
              value: customHeadersText,
              placeholder: 'X-Tenant-Id: tenant-1\nX-Correlation-Id: dev-local',
              onInput: (/** @type {any} */ e) => onCustomHeadersChange(e?.target?.value ?? ''),
            }),
          ),
        )
      : null,
  );
}

// ============================================================================
// Tab 1 — API Explorer
// ============================================================================

/**
 * Render a schema-driven form field input for a single field descriptor.
 * @param {{
 *   fieldKey: string,
 *   desc: any,
 *   value: any,
 *   error?: string,
 *   onChange: (nextVal: any) => void,
 * }} props
 */
function SchemaFieldControl({ fieldKey, desc, value, error, onChange }) {
  const kind = String(desc?.kind || desc?.type || 'string');
  const required = Boolean(desc && !desc.optional && !desc.hasDefault);
  const typeLabel = formatSchemaType(desc);
  const hintParts = [];
  if (desc?.description) hintParts.push(String(desc.description));
  if (desc?.hasDefault && desc.default !== undefined) {
    hintParts.push(`default: ${JSON.stringify(desc.default)}`);
  }
  const strVal = value === undefined || value === null ? '' : typeof value === 'object' ? JSON.stringify(value) : String(value);

  let control;
  if (kind === 'enum' && Array.isArray(desc?.values)) {
    control = h(
      'select',
      {
        class: 'rc-input rc-input-sm',
        style: { width: '100%' },
        value: strVal,
        onChange: (/** @type {any} */ e) => onChange(e?.target?.value ?? ''),
      },
      h('option', { value: '' }, required ? '-- Select value --' : '-- (unset) --'),
      ...desc.values.map((opt) =>
        h('option', { key: String(opt), value: String(opt) }, String(opt)),
      ),
    );
  } else if (kind === 'boolean') {
    control = h(
      'select',
      {
        class: 'rc-input rc-input-sm',
        style: { width: '100%' },
        value: strVal,
        onChange: (/** @type {any} */ e) => onChange(e?.target?.value ?? ''),
      },
      h('option', { value: '' }, '-- (unset) --'),
      h('option', { value: 'true' }, 'true'),
      h('option', { value: 'false' }, 'false'),
    );
  } else {
    const inputType = kind === 'number' || kind === 'integer' ? 'number' : 'text';
    const placeholder =
      desc?.example !== undefined
        ? String(typeof desc.example === 'object' ? JSON.stringify(desc.example) : desc.example)
        : desc?.constraints?.format
          ? `Enter ${desc.constraints.format}...`
          : `Enter ${fieldKey}...`;
    control = h(RcInput, {
      size: 'sm',
      type: inputType,
      status: error ? 'danger' : 'default',
      value: strVal,
      placeholder,
      onInput: (/** @type {any} */ e) => onChange(e?.target?.value ?? ''),
    });
  }

  return h(
    RcField,
    {
      label: h(
        'span',
        { style: { display: 'inline-flex', alignItems: 'center', gap: '0.4rem' } },
        h('span', { class: 'dt-mono' }, fieldKey),
        h('span', { class: 'dt-field-meta' }, typeLabel),
      ),
      required,
      error: error || undefined,
      hint: !error && hintParts.length > 0 ? hintParts.join(' · ') : undefined,
    },
    control,
  );
}

/**
 * Interactive Route Inspector, Schema-Driven Try-It-Out Form, Response Viewer, and Snippets.
 * @param {{
 *   route: any,
 *   authToken: string,
 *   globalHeaders: Record<string, string>,
 * }} props
 */
function RouteInspector({ route, authToken, globalHeaders }) {
  const pathParamNames = useMemo(() => {
    const fromPath = extractPathParamNames(route?.fullPath || '');
    const fromSchema =
      route?.schemas?.params?.kind === 'object' && route.schemas.params.fields
        ? Object.keys(route.schemas.params.fields)
        : [];
    return [...new Set([...fromPath, ...fromSchema])];
  }, [route?.id]);

  const queryFieldEntries = useMemo(() => {
    if (route?.schemas?.query?.kind === 'object' && route.schemas.query.fields) {
      return Object.entries(route.schemas.query.fields);
    }
    return [];
  }, [route?.id]);

  const headerFieldEntries = useMemo(() => {
    if (route?.schemas?.headers?.kind === 'object' && route.schemas.headers.fields) {
      return Object.entries(route.schemas.headers.fields);
    }
    return [];
  }, [route?.id]);

  const supportsBody = useMemo(() => {
    const m = String(route?.method || 'GET').toUpperCase();
    return Boolean(route?.schemas?.body) || ['POST', 'PUT', 'PATCH', 'DELETE'].includes(m);
  }, [route?.id]);

  const bodyIsObjectSchema = Boolean(
    route?.schemas?.body?.kind === 'object' &&
    route.schemas.body.fields &&
    Object.keys(route.schemas.body.fields).length > 0
  );

  const initialBodyText = useMemo(() => {
    if (!route?.schemas?.body) return '';
    try {
      return JSON.stringify(buildExampleValue(route.schemas.body), null, 2);
    } catch {
      return '{}';
    }
  }, [route?.id]);

  const [paramValues, setParamValues] = useState(/** @type {Record<string, string>} */ ({}));
  const [queryValues, setQueryValues] = useState(/** @type {Record<string, string>} */ ({}));
  const [headerValues, setHeaderValues] = useState(/** @type {Record<string, string>} */ ({}));
  const [bodyMode, setBodyMode] = useState(/** @type {'form' | 'json'} */ (bodyIsObjectSchema ? 'form' : 'json'));
  const [bodyFormValues, setBodyFormValues] = useState(/** @type {Record<string, string>} */ ({}));
  const [bodyJsonText, setBodyJsonText] = useState(initialBodyText);
  const [bypassValidation, setBypassValidation] = useState(false);

  const [sending, setSending] = useState(false);
  const [responseState, setResponseState] = useState(/** @type {any} */ (null));
  const [responseTab, setResponseTab] = useState(/** @type {'body' | 'headers'} */ ('body'));
  const [snippetTab, setSnippetTab] = useState(/** @type {'http' | 'fetch' | 'curl'} */ ('http'));
  const [copiedLabel, setCopiedLabel] = useState('');
  const abortRef = useRef(/** @type {AbortController | null} */ (null));
  const requestSeqRef = useRef(0);

  // Reset form state & abort in-flight request whenever the selected route changes or unmounts
  useEffect(() => {
    if (abortRef.current) {
      try {
        abortRef.current.abort();
      } catch {
        // ignore
      }
      abortRef.current = null;
    }
    requestSeqRef.current += 1;

    /** @type {Record<string, string>} */
    const nextParams = {};
    const paramFields = route?.schemas?.params?.fields || {};
    for (const key of pathParamNames) {
      const fd = paramFields[key];
      if (fd?.example !== undefined) nextParams[key] = String(fd.example);
      else if (fd?.hasDefault && fd.default !== undefined) nextParams[key] = String(fd.default);
      else nextParams[key] = '';
    }

    /** @type {Record<string, string>} */
    const nextQuery = {};
    for (const [key, fd] of queryFieldEntries) {
      if (fd?.hasDefault && fd.default !== undefined) nextQuery[key] = String(fd.default);
      else if (fd?.example !== undefined) nextQuery[key] = String(fd.example);
      else nextQuery[key] = '';
    }

    /** @type {Record<string, string>} */
    const nextHeaders = {};
    for (const [key, fd] of headerFieldEntries) {
      if (fd?.hasDefault && fd.default !== undefined) nextHeaders[key] = String(fd.default);
      else if (fd?.example !== undefined) nextHeaders[key] = String(fd.example);
      else nextHeaders[key] = '';
    }

    /** @type {Record<string, string>} */
    const nextBodyForm = {};
    if (bodyIsObjectSchema) {
      const ex = buildExampleValue(route.schemas.body) || {};
      for (const [key, fd] of Object.entries(route.schemas.body.fields)) {
        const val = Object.prototype.hasOwnProperty.call(ex, key) ? ex[key] : undefined;
        if (val !== undefined && val !== null) {
          nextBodyForm[key] = typeof val === 'object' ? JSON.stringify(val) : String(val);
        } else {
          nextBodyForm[key] = '';
        }
      }
    }

    setParamValues(nextParams);
    setQueryValues(nextQuery);
    setHeaderValues(nextHeaders);
    setBodyFormValues(nextBodyForm);
    setBodyJsonText(initialBodyText);
    setBodyMode(bodyIsObjectSchema ? 'form' : 'json');
    setBypassValidation(false);
    setSending(false);
    setResponseState(null);
    setCopiedLabel('');

    return () => {
      if (abortRef.current) {
        try {
          abortRef.current.abort();
        } catch {
          // ignore
        }
        abortRef.current = null;
      }
      requestSeqRef.current += 1;
    };
  }, [route?.id]);

  // Compute effective body JSON text (synced from Form mode when active)
  const effectiveBody = useMemo(() => {
    if (!supportsBody) return { text: '', parsed: undefined, jsonError: null };
    if (bodyMode === 'form' && bodyIsObjectSchema) {
      /** @type {Record<string, any>} */
      const obj = {};
      for (const [key, fd] of Object.entries(route.schemas.body.fields)) {
        const coerced = coerceFormInput(bodyFormValues[key], fd);
        if (coerced !== undefined) {
          obj[key] = coerced;
        }
      }
      return { text: JSON.stringify(obj, null, 2), parsed: obj, jsonError: null };
    }
    const raw = String(bodyJsonText || '').trim();
    if (!raw) return { text: '', parsed: undefined, jsonError: null };
    try {
      return { text: raw, parsed: JSON.parse(raw), jsonError: null };
    } catch (err) {
      return {
        text: raw,
        parsed: undefined,
        jsonError: err instanceof Error ? err.message : 'Invalid JSON syntax',
      };
    }
  }, [supportsBody, bodyMode, bodyIsObjectSchema, bodyFormValues, bodyJsonText, route?.id]);

  // Compute live validation issues across params, query, headers, and body
  const validation = useMemo(() => {
    /** @type {Record<string, string>} */
    const paramErrors = {};
    /** @type {Record<string, string>} */
    const queryErrors = {};
    /** @type {Record<string, string>} */
    const headerErrors = {};
    /** @type {Record<string, string>} */
    const bodyErrors = {};
    /** @type {Array<{ section: string, path: string, message: string }>} */
    const allIssues = [];

    // Path params
    const paramSchemaFields = route?.schemas?.params?.fields || {};
    for (const key of pathParamNames) {
      const rawVal = paramValues[key];
      const fd = paramSchemaFields[key];
      if (rawVal === undefined || String(rawVal).trim() === '') {
        paramErrors[key] = 'Path parameter is required';
        allIssues.push({ section: 'params', path: key, message: 'Path parameter is required' });
      } else if (fd) {
        const coerced = coerceFormInput(rawVal, fd);
        const res = validateDescriptorValue(fd, coerced, [key]);
        if (!res.ok) {
          paramErrors[key] = res.issues[0].message;
          for (const iss of res.issues) {
            allIssues.push({ section: 'params', path: iss.path.join('.') || key, message: iss.message });
          }
        }
      }
    }

    // Query params
    for (const [key, fd] of queryFieldEntries) {
      const coerced = coerceFormInput(queryValues[key], fd);
      const res = validateDescriptorValue(fd, coerced, [key]);
      if (!res.ok) {
        queryErrors[key] = res.issues[0].message;
        for (const iss of res.issues) {
          allIssues.push({ section: 'query', path: iss.path.join('.') || key, message: iss.message });
        }
      }
    }

    // Header schema params
    for (const [key, fd] of headerFieldEntries) {
      const coerced = coerceFormInput(headerValues[key], fd);
      const res = validateDescriptorValue(fd, coerced, [key]);
      if (!res.ok) {
        headerErrors[key] = res.issues[0].message;
        for (const iss of res.issues) {
          allIssues.push({ section: 'headers', path: iss.path.join('.') || key, message: iss.message });
        }
      }
    }

    // Body
    if (supportsBody) {
      if (effectiveBody.jsonError) {
        allIssues.push({ section: 'body', path: 'json', message: effectiveBody.jsonError });
      } else if (route?.schemas?.body) {
        const res = validateDescriptorValue(route.schemas.body, effectiveBody.parsed, []);
        if (!res.ok) {
          for (const iss of res.issues) {
            const p = iss.path.join('.') || 'body';
            if (!bodyErrors[p]) bodyErrors[p] = iss.message;
            allIssues.push({ section: 'body', path: p, message: iss.message });
          }
        }
      }
    }

    return {
      ok: allIssues.length === 0,
      paramErrors,
      queryErrors,
      headerErrors,
      bodyErrors,
      allIssues,
    };
  }, [route?.id, pathParamNames, paramValues, queryFieldEntries, queryValues, headerFieldEntries, headerValues, supportsBody, effectiveBody]);

  // Build effective headers & resolved URL for Try-It-Out and snippets (case-insensitive dedupe + Bearer normalization)
  const mergedHeaders = useMemo(() => {
    const cleanToken = normalizeBearerToken(authToken);
    const bearerLayer = cleanToken ? { Authorization: `Bearer ${cleanToken}` } : null;
    return mergeHeadersCaseInsensitive(globalHeaders, bearerLayer, headerValues);
  }, [globalHeaders, authToken, headerValues]);

  const origin =
    typeof window !== 'undefined' && window.location?.origin && window.location.origin !== 'null'
      ? window.location.origin
      : 'http://localhost:4000';

  const resolvedUrl = useMemo(
    () =>
      buildResolvedUrl({
        fullPath: route?.fullPath || '/',
        params: paramValues,
        query: queryValues,
        origin,
      }),
    [route?.fullPath, paramValues, queryValues, origin],
  );

  const snippetText = useMemo(() => {
    if (snippetTab === 'curl') {
      return generateCurlSnippet({
        method: route.method,
        fullUrl: resolvedUrl.fullUrl,
        headers: mergedHeaders,
        bodyText: effectiveBody.text,
      });
    }
    if (snippetTab === 'fetch') {
      return generateFetchSnippet({
        method: route.method,
        fullUrl: resolvedUrl.fullUrl,
        headers: mergedHeaders,
        bodyText: effectiveBody.text,
      });
    }
    return generateNulweldHttpSnippet({
      method: route.method,
      pathWithQuery: resolvedUrl.pathWithQuery,
      origin,
      headers: mergedHeaders,
      bodyText: effectiveBody.text,
    });
  }, [snippetTab, route.method, resolvedUrl, mergedHeaders, effectiveBody.text, origin]);

  async function handleSendRequest() {
    if (!bypassValidation && !validation.ok) return;
    if (typeof fetch !== 'function') return;

    if (!isSameOriginTarget(resolvedUrl.pathWithQuery, origin)) {
      setResponseState({
        ok: false,
        status: 0,
        statusText: 'Blocked',
        durationMs: 0,
        byteSize: 0,
        body: '',
        headers: [],
        error: 'Refused cross-origin Try-It-Out request (same-origin targets only).',
      });
      return;
    }

    if (abortRef.current) {
      try {
        abortRef.current.abort();
      } catch {
        // ignore
      }
    }
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    abortRef.current = controller;
    const seq = ++requestSeqRef.current;

    setSending(true);
    const start = typeof performance !== 'undefined' ? performance.now() : Date.now();

    try {
      const reqHeaders = new Headers();
      for (const [k, v] of Object.entries(mergedHeaders)) {
        if (k && v) reqHeaders.set(k, v);
      }
      const upperMethod = String(route.method || 'GET').toUpperCase();
      /** @type {RequestInit} */
      const init = {
        method: upperMethod,
        headers: reqHeaders,
        credentials: 'same-origin',
        signal: controller?.signal,
      };
      if (!['GET', 'HEAD'].includes(upperMethod) && effectiveBody.text) {
        if (!reqHeaders.has('content-type')) {
          reqHeaders.set('content-type', 'application/json');
        }
        init.body = effectiveBody.text;
      }

      const res = await fetch(resolvedUrl.pathWithQuery, init);
      if (seq !== requestSeqRef.current) return;
      const elapsedMs = (typeof performance !== 'undefined' ? performance.now() : Date.now()) - start;
      const rawText = await res.text();
      if (seq !== requestSeqRef.current) return;
      const byteSize = typeof TextEncoder !== 'undefined' ? new TextEncoder().encode(rawText).byteLength : rawText.length;

      let formattedBody = rawText;
      const contentType = res.headers.get('content-type') || '';
      if (rawText && (contentType.includes('json') || rawText.trim().startsWith('{') || rawText.trim().startsWith('['))) {
        try {
          formattedBody = JSON.stringify(JSON.parse(rawText), null, 2);
        } catch {
          formattedBody = rawText;
        }
      }

      /** @type {Array<{ name: string, value: string }>} */
      const resHeaders = [];
      res.headers.forEach((v, k) => {
        resHeaders.push({ name: k, value: v });
      });

      setResponseState({
        ok: res.ok,
        status: res.status,
        statusText: res.statusText || '',
        durationMs: Number(elapsedMs.toFixed(1)),
        byteSize,
        body: formattedBody,
        headers: resHeaders,
        error: null,
      });
    } catch (err) {
      if (seq !== requestSeqRef.current || /** @type {any} */ (err)?.name === 'AbortError') return;
      const elapsedMs = (typeof performance !== 'undefined' ? performance.now() : Date.now()) - start;
      setResponseState({
        ok: false,
        status: 0,
        statusText: 'Network Error',
        durationMs: Number(elapsedMs.toFixed(1)),
        byteSize: 0,
        body: '',
        headers: [],
        error: err instanceof Error ? err.message : String(err),
      });
    } finally {
      if (seq === requestSeqRef.current) {
        if (abortRef.current === controller) {
          abortRef.current = null;
        }
        setSending(false);
      }
    }
  }

  /**
   * @param {string} text
   * @param {string} label
   */
  async function handleCopy(text, label) {
    const ok = await copyToClipboard(text);
    setCopiedLabel(ok ? label : 'Copy unavailable');
    if (typeof setTimeout === 'function') {
      setTimeout(() => setCopiedLabel(''), 1800);
    }
  }

  const guards = Array.isArray(route.guards) ? route.guards : [];
  const interceptors = Array.isArray(route.interceptors) ? route.interceptors : [];
  const pipes = Array.isArray(route.pipes) ? route.pipes : [];
  const filters = Array.isArray(route.filters) ? route.filters : [];
  const roles = Array.isArray(route.roles) ? route.roles : [];
  const permissions = Array.isArray(route.permissions) ? route.permissions : [];
  const anyPermissions = Array.isArray(route.anyPermissions) ? route.anyPermissions : [];
  const tags = Array.isArray(route.tags) ? route.tags : [];

  return h(
    Fragment,
    null,
    // Route Overview Card
    h(
      RcCard,
      { bordered: true },
      h(
        'div',
        { class: 'dt-route-headline' },
        h(MethodBadge, { method: route.method }),
        h('span', { class: 'dt-route-fullpath' }, route.fullPath),
        h(RcBadge, { size: 'sm', status: 'default' }, `HTTP ${route.status ?? 200}`),
        route.version
          ? h(RcBadge, { size: 'sm', status: 'info' }, `v${Array.isArray(route.version) ? route.version.join(', v') : route.version}`)
          : null,
        route.isPublic
          ? h(RcBadge, { size: 'sm', status: 'success' }, 'Public')
          : guards.length > 0 || roles.length > 0 || permissions.length > 0 || anyPermissions.length > 0
            ? h(RcBadge, { size: 'sm', status: 'warning' }, 'Protected')
            : null,
      ),
      route.summary
        ? h('div', { style: { marginTop: '0.5rem', fontWeight: '600' } }, route.summary)
        : null,
      route.description
        ? h('div', { class: 'dt-muted', style: { marginTop: '0.25rem' } }, route.description)
        : null,
      h(
        'div',
        { class: 'dt-pill-row' },
        h(RcChip, { size: 'sm', status: 'default' }, `${route.module} / ${route.controller}.${route.handler}`),
        ...tags.map((t) => h(RcChip, { key: `tag-${t}`, size: 'sm', status: 'info' }, `#${t}`)),
        ...roles.map((r) => h(RcChip, { key: `role-${r}`, size: 'sm', status: 'warning' }, `role:${r}`)),
        ...permissions.map((p) => h(RcChip, { key: `perm-${p}`, size: 'sm', status: 'primary' }, `perm:${p}`)),
        ...anyPermissions.map((p) => h(RcChip, { key: `anyp-${p}`, size: 'sm', status: 'primary' }, `any-perm:${p}`)),
      ),
      guards.length > 0 || interceptors.length > 0 || pipes.length > 0 || filters.length > 0
        ? h(
            'div',
            { class: 'dt-pill-row', style: { marginTop: '0.45rem' } },
            ...guards.map((g, i) => h(RcBadge, { key: `g-${i}`, size: 'sm', status: 'warning', variant: 'outline' }, `Guard: ${g}`)),
            ...interceptors.map((x, i) => h(RcBadge, { key: `i-${i}`, size: 'sm', status: 'info', variant: 'outline' }, `Interceptor: ${x}`)),
            ...pipes.map((p, i) => h(RcBadge, { key: `p-${i}`, size: 'sm', status: 'primary', variant: 'outline' }, `Pipe: ${p}`)),
            ...filters.map((f, i) => h(RcBadge, { key: `f-${i}`, size: 'sm', status: 'danger', variant: 'outline' }, `Filter: ${f}`)),
          )
        : null,
    ),

    // Split Request Builder & Response / Snippets
    h(
      'div',
      { class: 'dt-section-grid' },
      // Left: Schema-Driven Try-It-Out Card
      h(
        RcCard,
        {
          title: 'Try It Out',
          subtitle: 'Schema-driven inputs with live client-side validation',
          bordered: true,
        },
        // Path Params
        pathParamNames.length > 0
          ? h(
              'div',
              { class: 'dt-form-group' },
              h('div', { class: 'dt-form-group-title' }, 'Path Parameters'),
              ...pathParamNames.map((key) =>
                h(SchemaFieldControl, {
                  key: `param-${key}`,
                  fieldKey: key,
                  desc: route?.schemas?.params?.fields?.[key] || { kind: 'string', optional: false },
                  value: paramValues[key] ?? '',
                  error: validation.paramErrors[key],
                  onChange: (val) => setParamValues((prev) => ({ ...prev, [key]: val })),
                }),
              ),
            )
          : null,

        // Query Params
        queryFieldEntries.length > 0
          ? h(
              'div',
              { class: 'dt-form-group' },
              h('div', { class: 'dt-form-group-title' }, 'Query Parameters'),
              ...queryFieldEntries.map(([key, fd]) =>
                h(SchemaFieldControl, {
                  key: `query-${key}`,
                  fieldKey: key,
                  desc: fd,
                  value: queryValues[key] ?? '',
                  error: validation.queryErrors[key],
                  onChange: (val) => setQueryValues((prev) => ({ ...prev, [key]: val })),
                }),
              ),
            )
          : null,

        // Header Schema Params
        headerFieldEntries.length > 0
          ? h(
              'div',
              { class: 'dt-form-group' },
              h('div', { class: 'dt-form-group-title' }, 'Request Headers'),
              ...headerFieldEntries.map(([key, fd]) =>
                h(SchemaFieldControl, {
                  key: `hdr-${key}`,
                  fieldKey: key,
                  desc: fd,
                  value: headerValues[key] ?? '',
                  error: validation.headerErrors[key],
                  onChange: (val) => setHeaderValues((prev) => ({ ...prev, [key]: val })),
                }),
              ),
            )
          : null,

        // Body Editor
        supportsBody
          ? h(
              'div',
              { class: 'dt-form-group' },
              h(
                'div',
                { class: 'dt-form-group-title' },
                h('span', null, 'Request Body (JSON)'),
                h(
                  'div',
                  { style: { display: 'inline-flex', gap: '0.25rem' } },
                  bodyIsObjectSchema
                    ? h(
                        RcButton,
                        {
                          size: 'sm',
                          variant: bodyMode === 'form' ? 'filled' : 'ghost',
                          status: 'primary',
                          onClick: () => {
                            if (bodyMode === 'json' && bodyJsonText && bodyJsonText.trim()) {
                              try {
                                const parsed = JSON.parse(bodyJsonText);
                                if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                                  /** @type {Record<string, string>} */
                                  const synced = {};
                                  for (const key of Object.keys(route.schemas.body.fields)) {
                                    const v = Object.prototype.hasOwnProperty.call(parsed, key) ? parsed[key] : undefined;
                                    if (v === undefined || v === null) synced[key] = '';
                                    else synced[key] = typeof v === 'object' ? JSON.stringify(v) : String(v);
                                  }
                                  setBodyFormValues(synced);
                                }
                              } catch {
                                // ignore invalid JSON when switching back to Form
                              }
                            }
                            setBodyMode('form');
                          },
                        },
                        'Form',
                      )
                    : null,
                  h(
                    RcButton,
                    {
                      size: 'sm',
                      variant: bodyMode === 'json' ? 'filled' : 'ghost',
                      status: 'primary',
                      onClick: () => {
                        if (bodyMode === 'form' && effectiveBody.text) {
                          setBodyJsonText(effectiveBody.text);
                        }
                        setBodyMode('json');
                      },
                    },
                    'Raw JSON',
                  ),
                  bodyMode === 'json' && initialBodyText
                    ? h(
                        RcButton,
                        {
                          size: 'sm',
                          variant: 'ghost',
                          status: 'secondary',
                          onClick: () => setBodyJsonText(initialBodyText),
                        },
                        'Reset Example',
                      )
                    : null,
                ),
              ),
              bodyMode === 'form' && bodyIsObjectSchema
                ? h(
                    Fragment,
                    null,
                    ...Object.entries(route.schemas.body.fields).map(([key, fd]) =>
                      h(SchemaFieldControl, {
                        key: `body-${key}`,
                        fieldKey: key,
                        desc: fd,
                        value: bodyFormValues[key] ?? '',
                        error: validation.bodyErrors[key],
                        onChange: (val) => setBodyFormValues((prev) => ({ ...prev, [key]: val })),
                      }),
                    ),
                  )
                : h('textarea', {
                    class: 'dt-code-editor',
                    'aria-label': 'Request JSON Body',
                    value: bodyJsonText,
                    placeholder: '{\n  \n}',
                    onInput: (/** @type {any} */ e) => setBodyJsonText(e?.target?.value ?? ''),
                  }),
            )
          : null,

        // Live Validation Banner
        !validation.ok
          ? h(
              RcAlert,
              {
                status: 'warning',
                variant: 'subtle',
                title: `Validation (${validation.allIssues.length} issue${validation.allIssues.length === 1 ? '' : 's'})`,
                style: { marginBottom: '0.75rem' },
              },
              ...validation.allIssues.slice(0, 6).map((iss, idx) =>
                h('div', { key: `iss-${idx}`, class: 'dt-mono' }, `[${iss.section}] ${iss.path}: ${iss.message}`),
              ),
            )
          : null,

        // Resolved URL Preview + Send Controls
        h(
          'div',
          { class: 'dt-url-preview', style: { marginBottom: '0.75rem' } },
          h('span', null, `${route.method} ${resolvedUrl.pathWithQuery}`),
        ),
        h(
          'div',
          { class: 'dt-actions-bar' },
          h(
            RcButton,
            {
              status: 'primary',
              loading: sending,
              disabled: !bypassValidation && !validation.ok,
              onClick: handleSendRequest,
            },
            sending ? 'Sending...' : 'Send Request',
          ),
          h(
            'label',
            { class: 'dt-muted', style: { display: 'inline-flex', alignItems: 'center', gap: '0.35rem', cursor: 'pointer' } },
            h('input', {
              type: 'checkbox',
              checked: bypassValidation,
              onChange: (/** @type {any} */ e) => setBypassValidation(Boolean(e?.target?.checked)),
            }),
            'Allow sending invalid payloads (test 400)',
          ),
        ),
      ),

      // Right: Response Inspector + Copyable Code Snippets
      h(
        'div',
        { style: { display: 'flex', flexDirection: 'column', gap: 'var(--spacing-md)' } },
        // Response Card
        h(
          RcCard,
          {
            title: 'Response Inspector',
            bordered: true,
            headerActions: responseState?.body
              ? h(
                  RcButton,
                  {
                    size: 'sm',
                    variant: 'ghost',
                    status: 'secondary',
                    onClick: () => handleCopy(responseState.body, 'response'),
                  },
                  h(RcIcon, { name: 'copy', size: 'sm' }),
                  copiedLabel === 'response' ? 'Copied' : 'Copy Body',
                )
              : null,
          },
          !responseState
            ? h('div', { class: 'dt-empty' }, 'Click "Send Request" to inspect status, latency, headers, and formatted payload.')
            : h(
                Fragment,
                null,
                h(
                  'div',
                  { class: 'dt-response-meta' },
                  h(
                    RcBadge,
                    { status: statusToBadgeTone(responseState.status), size: 'md' },
                    responseState.status ? `${responseState.status} ${responseState.statusText}` : 'ERROR',
                  ),
                  h('span', { class: 'dt-stat-pill' }, `${responseState.durationMs} ms`),
                  h('span', { class: 'dt-stat-pill' }, formatByteSize(responseState.byteSize)),
                  h(
                    'div',
                    { style: { marginLeft: 'auto', display: 'inline-flex', gap: '0.25rem' } },
                    h(
                      RcButton,
                      {
                        size: 'sm',
                        variant: responseTab === 'body' ? 'filled' : 'ghost',
                        status: 'primary',
                        onClick: () => setResponseTab('body'),
                      },
                      'Body',
                    ),
                    h(
                      RcButton,
                      {
                        size: 'sm',
                        variant: responseTab === 'headers' ? 'filled' : 'ghost',
                        status: 'primary',
                        onClick: () => setResponseTab('headers'),
                      },
                      `Headers (${responseState.headers?.length || 0})`,
                    ),
                  ),
                ),
                responseState.error
                  ? h(RcAlert, { status: 'danger', title: 'Request Failed' }, responseState.error)
                  : responseTab === 'body'
                    ? h('pre', { class: 'dt-pre' }, responseState.body || '(empty response body)')
                    : h(RcTable, {
                        columns: [
                          { key: 'name', label: 'Header' },
                          { key: 'value', label: 'Value' },
                        ],
                        rows: responseState.headers || [],
                        rowKey: 'name',
                        emptyText: 'No response headers',
                      }),
              ),
        ),

        // Copyable Code Snippets Card
        h(
          RcCard,
          {
            title: 'Code Snippets',
            bordered: true,
            headerActions: h(
              RcButton,
              {
                size: 'sm',
                variant: 'outline',
                status: 'primary',
                onClick: () => handleCopy(snippetText, 'snippet'),
              },
              h(RcIcon, { name: 'copy', size: 'sm' }),
              copiedLabel === 'snippet' ? 'Copied!' : 'Copy',
            ),
          },
          h(
            'div',
            { class: 'dt-pill-row', style: { marginBottom: '0.6rem', marginTop: 0 } },
            h(
              RcButton,
              {
                size: 'sm',
                variant: snippetTab === 'http' ? 'filled' : 'ghost',
                status: 'primary',
                onClick: () => setSnippetTab('http'),
              },
              '@nulweld/http',
            ),
            h(
              RcButton,
              {
                size: 'sm',
                variant: snippetTab === 'fetch' ? 'filled' : 'ghost',
                status: 'primary',
                onClick: () => setSnippetTab('fetch'),
              },
              'fetch',
            ),
            h(
              RcButton,
              {
                size: 'sm',
                variant: snippetTab === 'curl' ? 'filled' : 'ghost',
                status: 'primary',
                onClick: () => setSnippetTab('curl'),
              },
              'curl',
            ),
          ),
          h('pre', { class: 'dt-pre' }, snippetText),
        ),

        // Optional Response Schema Descriptor Preview
        route?.schemas?.response
          ? h(
              RcCard,
              { title: 'Response Schema', bordered: true },
              h('pre', { class: 'dt-pre' }, JSON.stringify(route.schemas.response, null, 2)),
            )
          : null,
      ),
    ),
  );
}

/**
 * Tab 1 — Complete API Explorer View (Global Auth Bar + Module/Controller/Route Sidebar + Workspace).
 * @param {{
 *   manifest: any,
 *   authToken?: string,
 *   onTokenChange?: (val: string) => void,
 *   customHeadersText?: string,
 *   onCustomHeadersChange?: (val: string) => void,
 * }} props
 */
export function ApiExplorerTab({
  manifest,
  authToken: controlledToken,
  onTokenChange: controlledOnTokenChange,
  customHeadersText: controlledHeaders,
  onCustomHeadersChange: controlledOnHeadersChange,
}) {
  const routes = Array.isArray(manifest?.routes) ? manifest.routes : [];
  const personas = Array.isArray(manifest?.personas) ? manifest.personas : [];

  const [search, setSearch] = useState('');
  const [methodFilter, setMethodFilter] = useState('ALL');
  const [selectedRouteId, setSelectedRouteId] = useState(routes[0]?.id || null);
  const [collapsedModules, setCollapsedModules] = useState(/** @type {Record<string, boolean>} */ ({}));

  const [internalToken, setInternalToken] = useState(() => safeSessionGet(AUTH_TOKEN_KEY, ''));
  const [internalHeadersText, setInternalHeadersText] = useState(() => safeSessionGet(AUTH_HEADERS_KEY, ''));

  const authToken = controlledToken !== undefined ? controlledToken : internalToken;
  const customHeadersText = controlledHeaders !== undefined ? controlledHeaders : internalHeadersText;

  const handleTokenChange = (/** @type {string} */ val) => {
    if (controlledOnTokenChange) {
      controlledOnTokenChange(val);
    } else {
      setInternalToken(val);
      safeSessionSet(AUTH_TOKEN_KEY, val);
    }
  };
  const handleCustomHeadersChange = (/** @type {string} */ val) => {
    if (controlledOnHeadersChange) {
      controlledOnHeadersChange(val);
    } else {
      setInternalHeadersText(val);
      safeSessionSet(AUTH_HEADERS_KEY, val);
    }
  };

  const globalHeaders = useMemo(() => parseCustomHeaders(customHeadersText), [customHeadersText]);

  const filteredGroups = useMemo(() => {
    const q = search.trim().toLowerCase();
    /** @type {Map<string, Map<string, any[]>>} */
    const modMap = new Map();

    for (const r of routes) {
      if (methodFilter !== 'ALL' && r.method !== methodFilter) continue;
      if (q) {
        const hay = [
          r.method,
          r.fullPath,
          r.summary,
          r.description,
          r.module,
          r.controller,
          r.handler,
          ...(r.tags || []),
          ...(r.roles || []),
          ...(r.permissions || []),
          ...(r.anyPermissions || []),
        ]
          .join(' ')
          .toLowerCase();
        if (!hay.includes(q)) continue;
      }
      const mName = String(r.module || 'Root');
      const cName = String(r.controller || 'Controller');
      if (!modMap.has(mName)) modMap.set(mName, new Map());
      const cMap = /** @type {Map<string, any[]>} */ (modMap.get(mName));
      if (!cMap.has(cName)) cMap.set(cName, []);
      /** @type {any[]} */ (cMap.get(cName)).push(r);
    }

    /** @type {Array<{ module: string, count: number, controllers: Array<{ name: string, routes: any[] }> }>} */
    const groups = [];
    for (const [mName, cMap] of modMap.entries()) {
      const controllers = [];
      let count = 0;
      for (const [cName, list] of cMap.entries()) {
        controllers.push({ name: cName, routes: list });
        count += list.length;
      }
      groups.push({ module: mName, count, controllers });
    }
    return groups;
  }, [routes, search, methodFilter]);

  const selectedRoute = useMemo(() => {
    if (!routes.length) return null;
    return routes.find((r) => r.id === selectedRouteId) || routes[0];
  }, [routes, selectedRouteId]);

  const methods = ['ALL', 'GET', 'POST', 'PUT', 'PATCH', 'DELETE'];

  return h(
    Fragment,
    null,
    h(AuthBar, {
      token: authToken,
      onTokenChange: handleTokenChange,
      customHeadersText,
      onCustomHeadersChange: handleCustomHeadersChange,
      personas,
    }),
    h(
      'div',
      { class: 'dt-explorer' },
      // Left Sidebar
      h(
        'aside',
        { class: 'dt-sidebar', 'aria-label': 'API Route Tree' },
        h(
          'div',
          { class: 'dt-sidebar-search' },
          h(RcInput, {
            size: 'sm',
            value: search,
            placeholder: 'Filter routes, controllers, tags, perms...',
            'aria-label': 'Filter routes',
            onInput: (/** @type {any} */ e) => setSearch(e?.target?.value ?? ''),
          }),
          h(
            'div',
            { class: 'dt-method-filters' },
            ...methods.map((m) =>
              h(
                'button',
                {
                  key: m,
                  type: 'button',
                  class: `dt-filter-btn${methodFilter === m ? ' is-active' : ''}`,
                  onClick: () => setMethodFilter(m),
                },
                m,
              ),
            ),
          ),
        ),
        h(
          'div',
          { class: 'dt-tree' },
          filteredGroups.length === 0
            ? h('div', { class: 'dt-empty' }, 'No matching routes found.')
            : filteredGroups.map((group) => {
                const isCollapsed = Boolean(collapsedModules[group.module]);
                return h(
                  'div',
                  { key: group.module, class: 'dt-module-group' },
                  h(
                    'button',
                    {
                      type: 'button',
                      class: 'dt-module-header',
                      'aria-expanded': isCollapsed ? 'false' : 'true',
                      onClick: () =>
                        setCollapsedModules((prev) => ({
                          ...prev,
                          [group.module]: !prev[group.module],
                        })),
                    },
                    h('span', null, group.module),
                    h('span', { class: 'dt-muted' }, `${group.count}`),
                  ),
                  !isCollapsed
                    ? group.controllers.map((ctrl) =>
                        h(
                          'div',
                          { key: `${group.module}:${ctrl.name}`, class: 'dt-controller-group' },
                          h('div', { class: 'dt-controller-title' }, ctrl.name),
                          ...ctrl.routes.map((r) => {
                            const isSelected = selectedRoute?.id === r.id;
                            const rbacPills = [
                              ...(r.permissions || []),
                              ...(r.anyPermissions || []),
                              ...(r.roles || []).map((x) => `role:${x}`),
                            ];
                            const isProtected =
                              !r.isPublic &&
                              (rbacPills.length > 0 || (r.guards && r.guards.length > 0));
                            return h(
                              'button',
                              {
                                key: r.id,
                                type: 'button',
                                class: `dt-route-item${isSelected ? ' is-selected' : ''}`,
                                onClick: () => setSelectedRouteId(r.id),
                              },
                              h(
                                'div',
                                { class: 'dt-route-row-top' },
                                h(MethodBadge, { method: r.method }),
                                h('span', { class: 'dt-route-path', title: r.fullPath }, r.fullPath),
                                r.isPublic
                                  ? h(RcBadge, { size: 'sm', status: 'success' }, 'Pub')
                                  : isProtected
                                    ? h(RcIcon, { name: 'shield', size: 'sm', status: 'warning' })
                                    : null,
                              ),
                              r.summary
                                ? h('div', { class: 'dt-route-summary' }, r.summary)
                                : null,
                              rbacPills.length > 0
                                ? h(
                                    'div',
                                    { class: 'dt-route-pills' },
                                    ...rbacPills.slice(0, 2).map((pill) =>
                                      h('span', { key: pill, class: 'dt-route-perm-pill' }, pill),
                                    ),
                                    rbacPills.length > 2
                                      ? h('span', { class: 'dt-route-perm-pill' }, `+${rbacPills.length - 2}`)
                                      : null,
                                  )
                                : null,
                            );
                          }),
                        ),
                      )
                    : null,
                );
              }),
        ),
      ),

      // Main Route Inspector Area
      h(
        'section',
        { class: 'dt-workspace', 'aria-label': 'Route Inspector' },
        selectedRoute
          ? h(RouteInspector, {
              key: selectedRoute.id,
              route: selectedRoute,
              authToken,
              globalHeaders,
            })
          : h(
              RcAlert,
              { status: 'info', title: 'No routes registered' },
              'Register controllers via defineController() or @Controller() to explore and test routes here.',
            ),
      ),
    ),
  );
}

// ============================================================================
// Tab 2 — ORM Entity & Relation Graph
// ============================================================================

/**
 * Tab 2 — ORM Entity & Relation Graph View.
 * @param {{ orm: any }} props
 */
export function OrmGraphTab({ orm }) {
  const entities = Array.isArray(orm?.entities) ? orm.entities : [];
  const relations = Array.isArray(orm?.relations) ? orm.relations : [];
  const migrations = orm?.migrations || { available: false, applied: [], pending: [], total: 0, upToDate: true };

  const [selectedEntity, setSelectedEntity] = useState(/** @type {string | null} */ (null));
  const [filterText, setFilterText] = useState('');
  const [showMigrations, setShowMigrations] = useState(false);

  const layout = useMemo(() => computeOrmGraphLayout(entities, relations), [entities, relations]);

  const filteredEntities = useMemo(() => {
    const q = filterText.trim().toLowerCase();
    if (!q) return entities;
    return entities.filter((e) => {
      const hay = [
        e.name,
        e.table,
        ...(e.columns || []).map((c) => `${c.propertyName} ${c.columnName} ${c.kind}`),
      ]
        .join(' ')
        .toLowerCase();
      return hay.includes(q);
    });
  }, [entities, filterText]);

  if (entities.length === 0 && !orm?.dataSource) {
    return h(
      'div',
      { class: 'dt-page' },
      h(
        RcAlert,
        { status: 'info', title: 'No @nulweld/orm DataSource Detected' },
        'Import OrmModule.forRoot(...) in your AppModule or pass { dataSource } to DevToolsModule.forRoot() to inspect entities, column flags, relation edges, and migration status.',
      ),
    );
  }

  return h(
    'div',
    { class: 'dt-page' },
    // Summary Bar
    h(
      'div',
      { class: 'dt-summary-strip' },
      h(RcBadge, { status: 'primary', size: 'md' }, `DataSource: ${orm.dataSource || 'default'}`),
      h(RcBadge, { status: 'info', size: 'md' }, `Dialect: ${orm.dialect || 'unknown'}`),
      h(RcBadge, { status: 'default', size: 'md' }, `${entities.length} Entities`),
      h(RcBadge, { status: 'default', size: 'md' }, `${relations.length} Relations`),
      h(
        RcBadge,
        {
          status: !migrations.available ? 'default' : migrations.upToDate ? 'success' : 'warning',
          size: 'md',
        },
        !migrations.available
          ? `Migrations: ${migrations.reason || 'Unavailable'}`
          : migrations.upToDate
            ? `Migrations: Up to date (${migrations.applied.length} applied)`
            : `Migrations: ${migrations.pending.length} pending / ${migrations.applied.length} applied`,
      ),
      h(
        RcButton,
        {
          size: 'sm',
          variant: 'outline',
          status: 'secondary',
          style: { marginLeft: 'auto' },
          onClick: () => setShowMigrations((v) => !v),
        },
        showMigrations ? 'Hide Migrations' : 'Migration Status',
      ),
    ),

    // Migration Status Card
    showMigrations
      ? h(
          RcCard,
          { title: 'Migration Status', bordered: true },
          h(
            'div',
            { class: 'dt-section-grid' },
            h(
              'div',
              null,
              h('div', { class: 'dt-form-group-title' }, `Applied (${migrations.applied?.length || 0})`),
              h(RcTable, {
                columns: [
                  { key: 'name', label: 'Migration' },
                  { key: 'appliedAt', label: 'Applied At' },
                  { key: 'executionMs', label: 'Duration (ms)', align: 'right' },
                ],
                rows: migrations.applied || [],
                rowKey: 'name',
                emptyText: 'No migrations applied yet.',
              }),
            ),
            h(
              'div',
              null,
              h('div', { class: 'dt-form-group-title' }, `Pending (${migrations.pending?.length || 0})`),
              h(RcTable, {
                columns: [
                  { key: 'name', label: 'Migration' },
                  { key: 'checksum', label: 'Checksum' },
                ],
                rows: migrations.pending || [],
                rowKey: 'name',
                emptyText: 'No pending migrations.',
              }),
            ),
          ),
        )
      : null,

    // Interactive SVG Entity-Relation Diagram
    entities.length > 0
      ? h(
          RcCard,
          {
            title: 'Entity & Relation Graph',
            subtitle: 'Click an entity node to highlight its 1:1, N:1, 1:N, and N:M relation edges',
            bordered: true,
            headerActions: selectedEntity
              ? h(
                  RcButton,
                  { size: 'sm', variant: 'ghost', status: 'secondary', onClick: () => setSelectedEntity(null) },
                  'Clear Selection',
                )
              : null,
          },
          h(
            'div',
            { class: 'dt-graph-wrap' },
            h(
              'svg',
              {
                class: 'dt-svg',
                viewBox: `0 0 ${layout.width} ${layout.height}`,
                width: layout.width,
                height: layout.height,
                role: 'img',
                'aria-label': 'ORM Entity Relation Graph',
              },
              // Edges layer
              ...layout.edges.map((edge) => {
                const isHighlighted =
                  selectedEntity === edge.fromEntity || selectedEntity === edge.toEntity;
                const pillW = Math.max(46, edge.label.length * 6.4 + 14);
                return h(
                  'g',
                  { key: edge.id },
                  h('path', {
                    d: edge.path,
                    class: `dt-svg-edge${isHighlighted ? ' is-highlighted' : ''}`,
                  }),
                  h('rect', {
                    x: edge.labelX - pillW / 2,
                    y: edge.labelY - 10,
                    width: pillW,
                    height: 20,
                    rx: 10,
                    class: 'dt-svg-edge-pill',
                  }),
                  h(
                    'text',
                    {
                      x: edge.labelX,
                      y: edge.labelY + 3.5,
                      'text-anchor': 'middle',
                      class: 'dt-svg-edge-label',
                    },
                    edge.label,
                  ),
                );
              }),
              // Entity Nodes layer
              ...layout.nodes.map((node) => {
                const isSelected = selectedEntity === node.name;
                return h(
                  'g',
                  {
                    key: node.name,
                    class: `dt-svg-node${isSelected ? ' is-selected' : ''}`,
                    style: { cursor: 'pointer' },
                    onClick: () => setSelectedEntity((cur) => (cur === node.name ? null : node.name)),
                  },
                  h('rect', {
                    x: node.x,
                    y: node.y,
                    width: node.width,
                    height: node.height,
                    rx: 6,
                    class: 'dt-svg-node-bg',
                  }),
                  h('rect', {
                    x: node.x + 1,
                    y: node.y + 1,
                    width: node.width - 2,
                    height: 35,
                    rx: 5,
                    class: 'dt-svg-node-header',
                  }),
                  h('text', { x: node.x + 10, y: node.y + 16, class: 'dt-svg-title' }, node.name),
                  h('text', { x: node.x + 10, y: node.y + 30, class: 'dt-svg-sub' }, node.table),
                  ...node.shownColumns.map((col, idx) => {
                    const cy = node.y + 52 + idx * 20;
                    const prefix = col.primary ? 'PK ' : col.isForeignKey ? 'FK ' : '   ';
                    const colText = `${prefix}${col.propertyName}: ${col.kind}`;
                    return h(
                      'text',
                      { key: `${node.name}.${col.propertyName}`, x: node.x + 10, y: cy, class: 'dt-svg-col' },
                      colText.length > 28 ? `${colText.slice(0, 27)}…` : colText,
                    );
                  }),
                  node.extraColumns > 0
                    ? h(
                        'text',
                        {
                          x: node.x + 10,
                          y: node.y + 52 + node.shownColumns.length * 20,
                          class: 'dt-svg-sub',
                        },
                        `+${node.extraColumns} more column${node.extraColumns === 1 ? '' : 's'}`,
                      )
                    : null,
                );
              }),
            ),
          ),
        )
      : null,

    // Search + Entity Detail Cards
    h(
      'div',
      { style: { maxWidth: '360px' } },
      h(RcInput, {
        size: 'sm',
        value: filterText,
        placeholder: 'Filter entities, tables, or columns...',
        'aria-label': 'Filter ORM entities',
        onInput: (/** @type {any} */ e) => setFilterText(e?.target?.value ?? ''),
      }),
    ),

    h(
      'div',
      { class: 'dt-cards-grid' },
      ...filteredEntities.map((ent) => {
        const isSelected = selectedEntity === ent.name;
        return h(
          RcCard,
          {
            key: ent.name,
            title: ent.name,
            subtitle: ent.schema ? `${ent.schema}.${ent.table}` : `table: ${ent.table}`,
            status: isSelected ? 'primary' : undefined,
            bordered: true,
            headerActions: h(
              'div',
              { class: 'dt-flag-list' },
              ent.softDelete ? h(RcBadge, { size: 'sm', status: 'warning' }, 'Soft Delete') : null,
              ent.versioned ? h(RcBadge, { size: 'sm', status: 'info' }, 'Versioned') : null,
            ),
          },
          h(RcTable, {
            columns: [
              {
                key: 'propertyName',
                label: 'Column',
                render: (/** @type {any} */ col) =>
                  h(
                    'div',
                    null,
                    h('div', { class: 'dt-mono', style: { fontWeight: '600' } }, col.propertyName),
                    col.columnName !== col.propertyName
                      ? h('div', { class: 'dt-muted dt-mono' }, col.columnName)
                      : null,
                  ),
              },
              {
                key: 'kind',
                label: 'Type',
                render: (/** @type {any} */ col) => h('span', { class: 'dt-mono' }, formatColumnType(col)),
              },
              {
                key: 'flags',
                label: 'Flags',
                render: (/** @type {any} */ col) =>
                  h(
                    'div',
                    { class: 'dt-flag-list' },
                    col.primary ? h(RcBadge, { size: 'sm', status: 'primary' }, 'PK') : null,
                    col.isForeignKey
                      ? h(
                          RcBadge,
                          { size: 'sm', status: 'info' },
                          col.references ? `FK -> ${col.references.table}.${col.references.column}` : 'FK',
                        )
                      : null,
                    col.unique ? h(RcBadge, { size: 'sm', status: 'success' }, 'UNIQUE') : null,
                    col.nullable
                      ? h(RcBadge, { size: 'sm', status: 'default' }, 'NULL')
                      : h(RcBadge, { size: 'sm', status: 'default', variant: 'outline' }, 'NOT NULL'),
                    col.indexed ? h(RcBadge, { size: 'sm', status: 'info', variant: 'outline' }, 'IDX') : null,
                    col.softDelete || col.isDeletedAt
                      ? h(RcBadge, { size: 'sm', status: 'warning' }, 'SOFT DEL')
                      : null,
                    col.version || col.isVersion
                      ? h(RcBadge, { size: 'sm', status: 'warning', variant: 'outline' }, 'VER')
                      : null,
                    col.autoIncrement || col.generated
                      ? h(RcBadge, { size: 'sm', status: 'default' }, col.generated || 'AUTO')
                      : null,
                    col.select === false
                      ? h(RcBadge, { size: 'sm', status: 'danger' }, 'HIDDEN')
                      : null,
                  ),
              },
            ],
            rows: ent.columns || [],
            rowKey: 'propertyName',
            emptyText: 'No columns',
          }),
          Array.isArray(ent.relations) && ent.relations.length > 0
            ? h(
                'div',
                { style: { marginTop: '0.75rem' } },
                h('div', { class: 'dt-form-group-title' }, 'Relations'),
                h(
                  'div',
                  { class: 'dt-pill-row' },
                  ...ent.relations.map((rel) =>
                    h(
                      RcChip,
                      {
                        key: `${ent.name}.${rel.propertyName}`,
                        size: 'sm',
                        status: rel.isOwning ? 'primary' : 'default',
                        onClick: () => rel.targetName && setSelectedEntity(rel.targetName),
                      },
                      `${rel.cardinality} ${rel.propertyName} -> ${rel.targetName || '?'}${rel.foreignKey ? ` (${rel.foreignKey})` : ''}`,
                    ),
                  ),
                ),
              )
            : null,
          Array.isArray(ent.indexes) && ent.indexes.length > 0
            ? h(
                'div',
                { style: { marginTop: '0.75rem' } },
                h('div', { class: 'dt-form-group-title' }, 'Indexes'),
                h(
                  'div',
                  { class: 'dt-pill-row' },
                  ...ent.indexes.map((idx) =>
                    h(
                      RcBadge,
                      { key: idx.name, size: 'sm', status: idx.unique ? 'success' : 'default', variant: 'outline' },
                      `${idx.unique ? 'UQ ' : ''}${idx.name} (${(idx.columns || []).join(', ')})`,
                    ),
                  ),
                ),
              )
            : null,
        );
      }),
    ),
  );
}

// ============================================================================
// Tab 3 — DI Module Inspector
// ============================================================================

/**
 * Map DI provider scope to Nulweld UI badge status.
 * @param {string} scope
 * @returns {'primary' | 'warning' | 'info' | 'default'}
 */
function scopeBadgeStatus(scope) {
  const s = String(scope || 'SINGLETON').toUpperCase();
  if (s === 'SINGLETON') return 'primary';
  if (s === 'REQUEST') return 'warning';
  if (s === 'TRANSIENT') return 'info';
  return 'default';
}

/**
 * Tab 3 — DI Module & Provider Inspector View.
 * @param {{ di: any }} props
 */
export function DiInspectorTab({ di }) {
  const allModules = Array.isArray(di?.modules) ? di.modules : [];
  const allEdges = Array.isArray(di?.edges) ? di.edges : [];
  const summary = di?.summary || {
    moduleCount: allModules.length,
    globalModuleCount: 0,
    providerCount: 0,
    controllerCount: 0,
    scopes: { SINGLETON: 0, REQUEST: 0, TRANSIENT: 0 },
  };

  const [search, setSearch] = useState('');
  const [selectedModule, setSelectedModule] = useState(/** @type {string | null} */ (di?.rootModule || null));
  const [showCore, setShowCore] = useState(true);

  const visibleModules = useMemo(() => {
    const q = search.trim().toLowerCase();
    return allModules.filter((m) => {
      if (!showCore && m.name === 'ResolveCoreModule') return false;
      if (!q) return true;
      const hay = [
        m.name,
        ...(m.imports || []),
        ...(m.exports || []),
        ...(m.providers || []).map((p) => `${p.token} ${p.scope} ${p.kind}`),
        ...(m.controllers || []).map((c) => `${c.name} ${c.prefix}`),
      ]
        .join(' ')
        .toLowerCase();
      return hay.includes(q);
    });
  }, [allModules, search, showCore]);

  const layout = useMemo(
    () => computeDiGraphLayout(visibleModules, allEdges, di?.rootModule || null),
    [visibleModules, allEdges, di?.rootModule],
  );

  return h(
    'div',
    { class: 'dt-page' },
    // Summary Strip
    h(
      'div',
      { class: 'dt-summary-strip' },
      di?.rootModule
        ? h(RcBadge, { status: 'primary', size: 'md' }, `Root: ${di.rootModule}`)
        : null,
      h(RcBadge, { status: 'default', size: 'md' }, `${summary.moduleCount} Modules`),
      h(RcBadge, { status: 'info', size: 'md' }, `${summary.globalModuleCount} Global`),
      h(RcBadge, { status: 'default', size: 'md' }, `${summary.controllerCount} Controllers`),
      h(RcBadge, { status: 'primary', variant: 'outline', size: 'sm' }, `SINGLETON: ${summary.scopes?.SINGLETON || 0}`),
      h(RcBadge, { status: 'warning', variant: 'outline', size: 'sm' }, `REQUEST: ${summary.scopes?.REQUEST || 0}`),
      h(RcBadge, { status: 'info', variant: 'outline', size: 'sm' }, `TRANSIENT: ${summary.scopes?.TRANSIENT || 0}`),
      h(
        'label',
        { class: 'dt-muted', style: { marginLeft: 'auto', display: 'inline-flex', alignItems: 'center', gap: '0.35rem', cursor: 'pointer' } },
        h('input', {
          type: 'checkbox',
          checked: showCore,
          onChange: (/** @type {any} */ e) => setShowCore(Boolean(e?.target?.checked)),
        }),
        'Show ResolveCoreModule',
      ),
    ),

    // SVG Module Dependency Graph
    visibleModules.length > 0
      ? h(
          RcCard,
          {
            title: 'DI Module Dependency Graph',
            subtitle: 'Click a module node to highlight its imports and dependents',
            bordered: true,
          },
          h(
            'div',
            { class: 'dt-graph-wrap' },
            h(
              'svg',
              {
                class: 'dt-svg',
                viewBox: `0 0 ${layout.width} ${layout.height}`,
                width: layout.width,
                height: layout.height,
                role: 'img',
                'aria-label': 'DI Module Dependency Graph',
              },
              ...layout.edges.map((edge) => {
                const isHighlighted = selectedModule === edge.from || selectedModule === edge.to;
                return h('path', {
                  key: edge.id,
                  d: edge.path,
                  class: `dt-svg-edge${isHighlighted ? ' is-highlighted' : ''}`,
                });
              }),
              ...layout.nodes.map((node) => {
                const mod = node.module;
                const isSelected = selectedModule === node.name;
                const provCount = mod.providers?.length || 0;
                const ctrlCount = mod.controllers?.length || 0;
                return h(
                  'g',
                  {
                    key: mod.id || node.name,
                    class: `dt-svg-node${isSelected ? ' is-selected' : ''}${node.isRoot ? ' is-root' : ''}`,
                    style: { cursor: 'pointer' },
                    onClick: () => setSelectedModule((cur) => (cur === node.name ? null : node.name)),
                  },
                  h('rect', {
                    x: node.x,
                    y: node.y,
                    width: node.width,
                    height: node.height,
                    rx: 6,
                    class: 'dt-svg-node-bg',
                  }),
                  h('rect', {
                    x: node.x + 1,
                    y: node.y + 1,
                    width: node.width - 2,
                    height: 30,
                    rx: 5,
                    class: 'dt-svg-node-header',
                  }),
                  h(
                    'text',
                    { x: node.x + 10, y: node.y + 20, class: 'dt-svg-title' },
                    node.name.length > 22 ? `${node.name.slice(0, 21)}…` : node.name,
                  ),
                  h(
                    'text',
                    { x: node.x + 10, y: node.y + 48, class: 'dt-svg-sub' },
                    `${provCount} providers · ${ctrlCount} controllers`,
                  ),
                  h(
                    'text',
                    { x: node.x + 10, y: node.y + 64, class: 'dt-svg-sub' },
                    `${node.isRoot ? 'ROOT ' : ''}${mod.global ? 'GLOBAL' : 'SCOPED'}`,
                  ),
                );
              }),
            ),
          ),
        )
      : null,

    // Search Input
    h(
      'div',
      { style: { maxWidth: '360px' } },
      h(RcInput, {
        size: 'sm',
        value: search,
        placeholder: 'Filter modules, providers, scopes, controllers...',
        'aria-label': 'Filter DI modules',
        onInput: (/** @type {any} */ e) => setSearch(e?.target?.value ?? ''),
      }),
    ),

    // Module Detail Cards
    h(
      'div',
      { class: 'dt-cards-grid' },
      ...visibleModules.map((mod) => {
        const isRoot = mod.name === di?.rootModule;
        const isSelected = selectedModule === mod.name;
        return h(
          RcCard,
          {
            key: mod.id || mod.name,
            title: mod.name,
            subtitle: mod.id || undefined,
            status: isSelected ? 'primary' : undefined,
            bordered: true,
            headerActions: h(
              'div',
              { class: 'dt-flag-list' },
              isRoot ? h(RcBadge, { size: 'sm', status: 'primary' }, 'ROOT') : null,
              mod.global ? h(RcBadge, { size: 'sm', status: 'info' }, 'GLOBAL') : null,
            ),
          },
          // Imports & Exports
          h(
            'div',
            { class: 'dt-form-group' },
            h('div', { class: 'dt-form-group-title' }, `Imports (${mod.imports?.length || 0})`),
            mod.imports && mod.imports.length > 0
              ? h(
                  'div',
                  { class: 'dt-pill-row' },
                  ...mod.imports.map((imp) =>
                    h(
                      RcChip,
                      {
                        key: `imp-${imp}`,
                        size: 'sm',
                        status: 'default',
                        onClick: () => setSelectedModule(imp),
                      },
                      imp,
                    ),
                  ),
                )
              : h('span', { class: 'dt-muted' }, 'None'),
          ),
          h(
            'div',
            { class: 'dt-form-group' },
            h('div', { class: 'dt-form-group-title' }, `Exports (${mod.exports?.length || 0})`),
            mod.exports && mod.exports.length > 0
              ? h(
                  'div',
                  { class: 'dt-pill-row' },
                  ...mod.exports.map((exp) =>
                    h(RcBadge, { key: `exp-${exp}`, size: 'sm', status: 'success', variant: 'outline' }, exp),
                  ),
                )
              : h('span', { class: 'dt-muted' }, 'None (encapsulated)'),
          ),
          // Controllers
          mod.controllers && mod.controllers.length > 0
            ? h(
                'div',
                { class: 'dt-form-group' },
                h('div', { class: 'dt-form-group-title' }, `Controllers (${mod.controllers.length})`),
                h(
                  'div',
                  { class: 'dt-pill-row' },
                  ...mod.controllers.map((c, idx) =>
                    h(RcChip, { key: `ctrl-${c.name}-${idx}`, size: 'sm', status: 'primary' }, `${c.name} (${c.prefix})`),
                  ),
                ),
              )
            : null,
          // Providers Table
          h(
            'div',
            null,
            h('div', { class: 'dt-form-group-title' }, `Providers (${mod.providers?.length || 0})`),
            h(RcTable, {
              columns: [
                {
                  key: 'token',
                  label: 'Token',
                  render: (/** @type {any} */ p) => h('span', { class: 'dt-mono' }, p.token),
                },
                {
                  key: 'kind',
                  label: 'Kind',
                  render: (/** @type {any} */ p) => h('span', { class: 'dt-muted dt-mono' }, p.kind),
                },
                {
                  key: 'scope',
                  label: 'Scope',
                  render: (/** @type {any} */ p) => h(RcBadge, { size: 'sm', status: scopeBadgeStatus(p.scope) }, p.scope),
                },
                {
                  key: 'exported',
                  label: 'Visibility',
                  render: (/** @type {any} */ p) =>
                    h(
                      RcBadge,
                      { size: 'sm', status: p.exported ? 'success' : 'default', variant: 'outline' },
                      p.exported ? 'Exported' : 'Private',
                    ),
                },
              ],
              rows: mod.providers || [],
              rowKey: (/** @type {any} */ p, /** @type {number} */ i) => `${p.token}-${i}`,
              emptyText: 'No providers declared',
            }),
          ),
        );
      }),
    ),
  );
}

// ============================================================================
// Root DevTools Application Component
// ============================================================================

/**
 * Root Nulweld UI Fluent Developer Portal component.
 * Accepts optional `initialManifest` and `initialTab` for deterministic SSR / unit testing.
 *
 * @param {{
 *   config?: { title?: string, basePath?: string, manifestPath?: string, defaultTheme?: string },
 *   initialManifest?: any,
 *   initialTab?: 'api' | 'orm' | 'di',
 * }} [props]
 */
export function DevToolsApp(props = {}) {
  const cfg = useMemo(() => ({ ...readDomConfig(), ...(props.config || {}) }), []);
  const themeSvc = (() => {
    try {
      return useTheme();
    } catch {
      return null;
    }
  })();

  const [activeTab, setActiveTab] = useState(/** @type {'api' | 'orm' | 'di'} */ (props.initialTab || 'api'));
  const [manifest, setManifest] = useState(props.initialManifest || null);
  const [loading, setLoading] = useState(!props.initialManifest);
  const [error, setError] = useState(/** @type {string | null} */ (null));
  const [authRequired, setAuthRequired] = useState(false);
  const [authToken, setAuthToken] = useState(() => safeSessionGet(AUTH_TOKEN_KEY, ''));
  const [customHeadersText, setCustomHeadersText] = useState(() => safeSessionGet(AUTH_HEADERS_KEY, ''));
  const [localTheme, setLocalTheme] = useState(() => {
    const saved = safeLocalGet(THEME_STORAGE_KEY, '');
    return saved === 'dark' || saved === 'default' ? saved : cfg.defaultTheme === 'dark' ? 'dark' : 'default';
  });
  const manifestSeqRef = useRef(0);
  const manifestAbortRef = useRef(/** @type {AbortController | null} */ (null));

  const handleTokenChange = (/** @type {string} */ val) => {
    setAuthToken(val);
    safeSessionSet(AUTH_TOKEN_KEY, val);
  };
  const handleCustomHeadersChange = (/** @type {string} */ val) => {
    setCustomHeadersText(val);
    safeSessionSet(AUTH_HEADERS_KEY, val);
  };

  const currentTheme = themeSvc ? themeSvc.theme.value : localTheme;
  const isDark = currentTheme === 'dark';

  async function loadManifest(overrideToken) {
    if (typeof fetch !== 'function') return;
    if (!isSameOriginTarget(cfg.manifestPath)) {
      setError('Refused cross-origin manifest URL.');
      setLoading(false);
      return;
    }

    if (manifestAbortRef.current) {
      try {
        manifestAbortRef.current.abort();
      } catch {
        // ignore
      }
    }
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    manifestAbortRef.current = controller;
    const seq = ++manifestSeqRef.current;

    setLoading(true);
    setError(null);
    setAuthRequired(false);
    try {
      const effectiveToken = normalizeBearerToken(
        typeof overrideToken === 'string' ? overrideToken : (authToken || safeSessionGet(AUTH_TOKEN_KEY, ''))
      );
      /** @type {Record<string, string>} */
      const headers = { accept: 'application/json' };
      if (effectiveToken) {
        headers.Authorization = `Bearer ${effectiveToken}`;
      }
      const res = await fetch(cfg.manifestPath, {
        headers,
        credentials: 'same-origin',
        signal: controller?.signal,
      });
      if (seq !== manifestSeqRef.current) return;
      if (!res.ok) {
        if (res.status === 401 || res.status === 403) {
          setAuthRequired(true);
        }
        throw new Error(`Failed to fetch manifest (${res.status} ${res.statusText})`);
      }
      const data = await res.json();
      if (seq !== manifestSeqRef.current) return;
      setManifest(data);
    } catch (err) {
      if (seq !== manifestSeqRef.current || /** @type {any} */ (err)?.name === 'AbortError') return;
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (seq === manifestSeqRef.current) {
        if (manifestAbortRef.current === controller) {
          manifestAbortRef.current = null;
        }
        setLoading(false);
      }
    }
  }

  useEffect(() => {
    if (themeSvc && currentTheme !== localTheme) {
      themeSvc.setTheme(localTheme);
    } else {
      applyThemeClass(currentTheme);
    }
  }, []);

  useEffect(() => {
    if (!props.initialManifest) {
      loadManifest();
    }
    return () => {
      if (manifestAbortRef.current) {
        try {
          manifestAbortRef.current.abort();
        } catch {
          // ignore
        }
        manifestAbortRef.current = null;
      }
    };
  }, []);

  function handleToggleTheme() {
    const next = isDark ? 'default' : 'dark';
    safeLocalSet(THEME_STORAGE_KEY, next);
    setLocalTheme(next);
    if (themeSvc) {
      themeSvc.setTheme(next);
    } else {
      applyThemeClass(next);
    }
  }

  const portalTitle = manifest?.meta?.title || cfg.title || 'Nulweld API Explorer';
  const routeCount = manifest?.routes?.length ?? 0;
  const entityCount = manifest?.orm?.entities?.length ?? 0;
  const moduleCount = manifest?.di?.modules?.length ?? 0;

  return h(
    'div',
    { class: `dt-shell ${isDark ? 'rc-theme-dark' : 'rc-theme-default'}` },
    h(
      RcNavbar,
      { position: 'sticky', class: 'dt-navbar' },
      h(
        RcNavbarBrand,
        { class: 'dt-brand' },
        h(
          'span',
          { class: 'dt-brand-logo', 'aria-hidden': 'true' },
          h(
            'svg',
            { width: 28, height: 28, viewBox: '0 0 512 512', fill: 'none', xmlns: 'http://www.w3.org/2000/svg' },
            h('rect', { width: 512, height: 512, rx: 96, fill: '#5BA3E6' }),
            h(
              'g',
              { transform: 'translate(96 96) scale(7.2727)' },
              h('path', { d: 'M2 8.8L12.2 24V43H2V8.8Z', fill: '#FFFFFF' }),
              h('path', { d: 'M2 1H13.8L42 43H30.2L2 1Z', fill: '#FFFFFF' }),
              h('path', { d: 'M31.8 1H42V35.2L31.8 20V1Z', fill: '#FFFFFF' }),
            ),
          ),
        ),
        h('span', null, portalTitle),
        manifest?.meta?.environment
          ? h(RcBadge, { size: 'sm', status: 'info' }, manifest.meta.environment)
          : null,
      ),
      h(
        'nav',
        { class: 'dt-nav-tabs', role: 'tablist', 'aria-label': 'Developer Portal Views' },
        h(
          'button',
          {
            type: 'button',
            role: 'tab',
            'aria-selected': activeTab === 'api' ? 'true' : 'false',
            class: `dt-nav-tab${activeTab === 'api' ? ' is-active' : ''}`,
            onClick: () => setActiveTab('api'),
          },
          h(RcIcon, { name: 'globe', size: 'sm' }),
          h('span', null, 'API Explorer'),
          h('span', { class: 'dt-nav-count' }, String(routeCount)),
        ),
        h(
          'button',
          {
            type: 'button',
            role: 'tab',
            'aria-selected': activeTab === 'orm' ? 'true' : 'false',
            class: `dt-nav-tab${activeTab === 'orm' ? ' is-active' : ''}`,
            onClick: () => setActiveTab('orm'),
          },
          h(RcIcon, { name: 'layers', size: 'sm' }),
          h('span', null, 'ORM Graph'),
          h('span', { class: 'dt-nav-count' }, String(entityCount)),
        ),
        h(
          'button',
          {
            type: 'button',
            role: 'tab',
            'aria-selected': activeTab === 'di' ? 'true' : 'false',
            class: `dt-nav-tab${activeTab === 'di' ? ' is-active' : ''}`,
            onClick: () => setActiveTab('di'),
          },
          h(RcIcon, { name: 'cube', size: 'sm' }),
          h('span', null, 'DI Inspector'),
          h('span', { class: 'dt-nav-count' }, String(moduleCount)),
        ),
      ),
      h(RcNavbarSpacer, null),
      h(
        RcNavbarActions,
        { class: 'dt-header-actions' },
        h(
          RcButton,
          {
            size: 'sm',
            variant: 'ghost',
            status: 'secondary',
            'aria-label': 'Refresh manifest',
            onClick: () => loadManifest(),
          },
          h(RcIcon, { name: 'refresh', size: 'sm' }),
          'Refresh',
        ),
        h(
          RcButton,
          {
            size: 'sm',
            variant: 'outline',
            status: 'secondary',
            'aria-label': isDark ? 'Switch to Fluent Light theme' : 'Switch to Fluent Dark theme',
            onClick: handleToggleTheme,
          },
          h(RcIcon, { name: isDark ? 'sun' : 'moon', size: 'sm' }),
          isDark ? 'Light' : 'Dark',
        ),
      ),
    ),

    h(
      'main',
      { class: 'dt-main' },
      loading && !manifest
        ? h(
            'div',
            { class: 'dt-boot-loading' },
            h(RcSpinner, { size: 'lg', status: 'primary', message: 'Introspecting Nulweld Server...' }),
          )
        : error
          ? h(
              'div',
              { class: 'dt-page' },
              h(
                RcAlert,
                {
                  status: 'danger',
                  title: authRequired ? 'Authentication required to load introspection manifest' : 'Failed to load introspection manifest',
                  action: 'Retry',
                  onAction: () => loadManifest(),
                },
                error,
              ),
              authRequired
                ? h(
                    RcCard,
                    {
                      title: 'Authenticate DevTools Session',
                      subtitle: 'This DevTools endpoint is protected by a guard. Provide a Bearer JWT token to fetch the manifest.',
                      bordered: true,
                      style: { maxWidth: '520px', marginTop: '0.75rem' },
                    },
                    h(
                      RcField,
                      { label: 'Authorization Bearer Token' },
                      h(RcInput, {
                        size: 'sm',
                        type: 'password',
                        value: authToken,
                        placeholder: 'Paste JWT / Bearer token...',
                        'aria-label': 'Manifest Bearer Token',
                        onInput: (/** @type {any} */ e) => handleTokenChange(e?.target?.value ?? ''),
                      }),
                    ),
                    h(
                      'div',
                      { style: { marginTop: '0.75rem', display: 'flex', gap: '0.5rem' } },
                      h(
                        RcButton,
                        {
                          size: 'sm',
                          status: 'primary',
                          onClick: () => loadManifest(authToken),
                        },
                        'Connect & Load Manifest',
                      ),
                    ),
                  )
                : null,
            )
          : activeTab === 'api'
            ? h(ApiExplorerTab, {
                manifest,
                authToken,
                onTokenChange: handleTokenChange,
                customHeadersText,
                onCustomHeadersChange: handleCustomHeadersChange,
              })
            : activeTab === 'orm'
              ? h(OrmGraphTab, { orm: manifest?.orm })
              : h(DiInspectorTab, { di: manifest?.di }),
    ),
  );
}

/**
 * Mount the Nulweld UI Fluent Developer Portal into a DOM container element.
 * @param {Element} target
 * @param {{ config?: any, initialManifest?: any, initialTab?: 'api' | 'orm' | 'di' }} [options]
 */
export function mountDevTools(target, options = {}) {
  const cfg = { ...readDomConfig(), ...(options.config || {}) };
  const savedTheme = safeLocalGet(THEME_STORAGE_KEY, '');
  const initialTheme =
    savedTheme === 'dark' || savedTheme === 'default'
      ? savedTheme
      : cfg.defaultTheme === 'dark'
        ? 'dark'
        : 'default';

  const app = createApp(() => h(DevToolsApp, options));
  app.use(nulweldUI({ theme: initialTheme, stylesHref: null }));
  app.mount(target);
  return app;
}

// Auto-mount when loaded directly in a browser page with `#devtools-root`
if (typeof document !== 'undefined' && typeof window !== 'undefined') {
  const rootEl = document.getElementById('devtools-root');
  if (rootEl) {
    mountDevTools(rootEl);
  }
}
