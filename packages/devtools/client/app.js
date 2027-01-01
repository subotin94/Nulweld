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
  Component,
  signal,
  batch,
  inject,
  createApp,
} from '../../core/index.js';
import {
  nulweldComponents,
  THEME_TOKEN,
  applyThemeClass,
  NcNavbar,
  NcNavbarBrand,
  NcNavbarSpacer,
  NcNavbarActions,
  NcButton,
  NcBadge,
  NcCard,
  NcAlert,
  NcChip,
  NcSpinner,
  NcIcon,
  NcField,
  NcInput,
  NcTable,
} from '../../components/index.js';
import {
  extractPathParamNames,
  extractPathParams,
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
const SAFE_HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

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
      if (!name || !SAFE_HEADER_NAME_RE.test(name) || name === '__proto__' || name === 'constructor' || name === 'prototype') continue;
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
  if (
    !raw ||
    /[\x00-\x1f\x7f]/.test(raw) ||
    raw.startsWith('//') ||
    raw.startsWith('\\\\') ||
    raw.startsWith('/\\') ||
    raw.startsWith('\\') ||
    (/^[a-z][a-z0-9+.-]*:/i.test(raw) && !currentOrigin)
  ) {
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
    if (resolved.username || resolved.password) return false;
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
class AuthBar extends Component {
  showToken = signal(false);
  showExtraHeaders = signal(false);

  render() {
    const { token, onTokenChange, customHeadersText, onCustomHeadersChange, personas } = this.props;
    const showToken = this.showToken.value;
    const showExtraHeaders = this.showExtraHeaders.value;

    const hasToken = Boolean(token && token.trim());
    const extraCount = Object.keys(parseCustomHeaders(customHeadersText)).length;

    return h(
      'div',
      { class: 'dt-auth-bar', role: 'region', 'aria-label': 'Global Authentication Bar' },
      h(
        'span',
        { class: 'dt-auth-label' },
        h(NcIcon, { name: 'shield', size: 'sm', status: hasToken ? 'success' : 'basic' }),
        'Bearer Token',
      ),
      h(
        'div',
        { class: 'dt-auth-input-wrap' },
        h(NcInput, {
          size: 'sm',
          type: showToken ? 'text' : 'password',
          value: token,
          placeholder: 'Paste JWT / Bearer token (persisted in sessionStorage)...',
          'aria-label': 'Global Bearer Token',
          onInput: (/** @type {any} */ e) => onTokenChange(e?.target?.value ?? ''),
        }),
        h(
          NcButton,
          {
            size: 'sm',
            variant: 'ghost',
            status: 'secondary',
            onClick: () => {
              this.showToken.value = !this.showToken.peek();
            },
          },
          showToken ? 'Hide' : 'Show',
        ),
        hasToken
          ? h(
              NcButton,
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
        NcButton,
        {
          size: 'sm',
          variant: 'outline',
          status: 'secondary',
          onClick: () => {
            this.showExtraHeaders.value = !this.showExtraHeaders.peek();
          },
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
                NcChip,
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
          NcBadge,
          { status: hasToken ? 'success' : 'default', size: 'sm' },
          hasToken ? 'Bearer Active' : 'No Auth Token',
        ),
      ),
      showExtraHeaders
        ? h(
            'div',
            { style: { width: '100%', paddingTop: '0.35rem' } },
            h(
              NcField,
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
}

// ============================================================================
// Tab 1 — API Explorer
// ============================================================================

/**
 * Build a deterministic, DOM-safe HTML `id` for a schema form field.
 * @param {string} section
 * @param {string} fieldKey
 * @returns {string}
 */
function buildSchemaFieldId(section, fieldKey) {
  const safeSection = String(section || 'field').replace(/[^A-Za-z0-9_-]/g, '-');
  const rawKey = String(fieldKey || 'value');
  const safeKey = rawKey.replace(/[^A-Za-z0-9_-]/g, (ch) => `_x${ch.charCodeAt(0).toString(16)}_`);
  return `dt-field-${safeSection}-${safeKey}`;
}

/**
 * Render a schema-driven form field input for a single field descriptor.
 * @param {{
 *   fieldKey: string,
 *   section?: string,
 *   desc: any,
 *   value: any,
 *   error?: string,
 *   onChange: (nextVal: any) => void,
 * }} props
 */
function SchemaFieldControl({ fieldKey, section = 'field', desc, value, error, onChange }) {
  const kind = String(desc?.kind || desc?.type || 'string');
  const required = Boolean(desc && !desc.optional && !desc.hasDefault);
  const typeLabel = formatSchemaType(desc);
  const hintParts = [];
  if (desc?.description) hintParts.push(String(desc.description));
  if (desc?.hasDefault && desc.default !== undefined) {
    hintParts.push(`default: ${JSON.stringify(desc.default)}`);
  }
  const strVal = value === undefined || value === null ? '' : typeof value === 'object' ? JSON.stringify(value) : String(value);

  const fieldId = buildSchemaFieldId(section, fieldKey);
  const hintText = !error && hintParts.length > 0 ? hintParts.join(' · ') : undefined;
  const describedById = error
    ? `${fieldId}-error`
    : hintText
      ? `${fieldId}-hint`
      : undefined;

  const selectClass = error ? 'nc-input nc-input-sm nc-input-danger' : 'nc-input nc-input-sm';

  let control;
  if (kind === 'enum' && Array.isArray(desc?.values)) {
    control = h(
      'select',
      {
        id: fieldId,
        class: selectClass,
        style: { width: '100%' },
        value: strVal,
        required: required || undefined,
        'aria-describedby': describedById,
        'aria-invalid': error ? 'true' : undefined,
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
        id: fieldId,
        class: selectClass,
        style: { width: '100%' },
        value: strVal,
        required: required || undefined,
        'aria-describedby': describedById,
        'aria-invalid': error ? 'true' : undefined,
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
    control = h(NcInput, {
      size: 'sm',
      type: inputType,
      status: error ? 'danger' : 'default',
      value: strVal,
      placeholder,
      onInput: (/** @type {any} */ e) => onChange(e?.target?.value ?? ''),
    });
  }

  return h(
    NcField,
    {
      forId: fieldId,
      label: h(
        'span',
        { style: { display: 'inline-flex', alignItems: 'center', gap: '0.4rem' } },
        h('span', { class: 'dt-mono' }, fieldKey),
        h('span', { class: 'dt-field-meta' }, typeLabel),
      ),
      required,
      error: error || undefined,
      hint: hintText,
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
class RouteInspector extends Component {
  paramValues = signal(/** @type {Record<string, string>} */ ({}));
  queryValues = signal(/** @type {Record<string, string>} */ ({}));
  headerValues = signal(/** @type {Record<string, string>} */ ({}));
  bodyMode = signal(/** @type {'form' | 'json'} */ ('json'));
  bodyFormValues = signal(/** @type {Record<string, string>} */ ({}));
  bodyJsonText = signal('');
  bypassValidation = signal(false);

  sending = signal(false);
  responseState = signal(/** @type {any} */ (null));
  responseTab = signal(/** @type {'body' | 'headers'} */ ('body'));
  snippetTab = signal(/** @type {'http' | 'fetch' | 'curl'} */ ('http'));
  maskSnippetSecrets = signal(true);
  copiedLabel = signal('');
  /** @type {AbortController | null} */
  abortController = null;
  /** @type {ReturnType<typeof setTimeout> | null} */
  copyTimer = null;
  requestSeq = 0;

  _abortPending() {
    if (this.abortController) {
      try {
        this.abortController.abort();
      } catch {
        // ignore
      }
      this.abortController = null;
    }
    if (this.copyTimer !== null) {
      clearTimeout(this.copyTimer);
      this.copyTimer = null;
    }
    this.requestSeq += 1;
  }

  /** @param {any} route */
  _resetForRoute(route) {
    this._abortPending();

    const parsedPathParams = extractPathParams(route?.fullPath || '');
    const optionalPathParams = new Set(parsedPathParams.filter((p) => p.optional).map((p) => p.name));
    const fromPath = parsedPathParams.map((p) => p.name);
    const fromSchema =
      route?.schemas?.params?.kind === 'object' && route.schemas.params.fields
        ? Object.keys(route.schemas.params.fields)
        : [];
    const pathParamNames = [...new Set([...fromPath, ...fromSchema])];
    const queryFieldEntries =
      route?.schemas?.query?.kind === 'object' && route.schemas.query.fields
        ? Object.entries(route.schemas.query.fields)
        : [];
    const headerFieldEntries =
      route?.schemas?.headers?.kind === 'object' && route.schemas.headers.fields
        ? Object.entries(route.schemas.headers.fields)
        : [];
    const bodyIsObjectSchema = Boolean(
      route?.schemas?.body?.kind === 'object' &&
      route.schemas.body.fields &&
      Object.keys(route.schemas.body.fields).length > 0
    );
    let initialBodyText = '';
    if (route?.schemas?.body) {
      try {
        initialBodyText = JSON.stringify(buildExampleValue(route.schemas.body), null, 2);
      } catch {
        initialBodyText = '{}';
      }
    }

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
      for (const [key] of Object.entries(route.schemas.body.fields)) {
        const val = Object.prototype.hasOwnProperty.call(ex, key) ? ex[key] : undefined;
        if (val !== undefined && val !== null) {
          nextBodyForm[key] = typeof val === 'object' ? JSON.stringify(val) : String(val);
        } else {
          nextBodyForm[key] = '';
        }
      }
    }

    batch(() => {
      this.paramValues.value = nextParams;
      this.queryValues.value = nextQuery;
      this.headerValues.value = nextHeaders;
      this.bodyFormValues.value = nextBodyForm;
      this.bodyJsonText.value = initialBodyText;
      this.bodyMode.value = bodyIsObjectSchema ? 'form' : 'json';
      this.bypassValidation.value = false;
      this.sending.value = false;
      this.responseState.value = null;
      this.copiedLabel.value = '';
    });
  }

  onInit() {
    this._resetForRoute(this.props.route);
  }

  /** @param {any} changes */
  onChanges(changes) {
    if (
      changes.route &&
      !changes.route.firstChange &&
      changes.route.previousValue?.id !== changes.route.currentValue?.id
    ) {
      this._resetForRoute(changes.route.currentValue);
    }
  }

  onDestroy() {
    this._abortPending();
  }

  render() {
    const { route, authToken, globalHeaders } = this.props;

    const parsedPathParams = extractPathParams(route?.fullPath || '');
    const optionalPathParams = new Set(parsedPathParams.filter((p) => p.optional).map((p) => p.name));
    const fromPath = parsedPathParams.map((p) => p.name);
    const fromSchema =
      route?.schemas?.params?.kind === 'object' && route.schemas.params.fields
        ? Object.keys(route.schemas.params.fields)
        : [];
    const pathParamNames = [...new Set([...fromPath, ...fromSchema])];

    const queryFieldEntries =
      route?.schemas?.query?.kind === 'object' && route.schemas.query.fields
        ? Object.entries(route.schemas.query.fields)
        : [];

    const headerFieldEntries =
      route?.schemas?.headers?.kind === 'object' && route.schemas.headers.fields
        ? Object.entries(route.schemas.headers.fields)
        : [];

    const upperRouteMethod = String(route?.method || 'GET').toUpperCase();
    const supportsBody =
      Boolean(route?.schemas?.body) || ['POST', 'PUT', 'PATCH', 'DELETE'].includes(upperRouteMethod);

    const bodyIsObjectSchema = Boolean(
      route?.schemas?.body?.kind === 'object' &&
      route.schemas.body.fields &&
      Object.keys(route.schemas.body.fields).length > 0
    );

    let initialBodyText = '';
    if (route?.schemas?.body) {
      try {
        initialBodyText = JSON.stringify(buildExampleValue(route.schemas.body), null, 2);
      } catch {
        initialBodyText = '{}';
      }
    }

    const paramValues = this.paramValues.value;
    const queryValues = this.queryValues.value;
    const headerValues = this.headerValues.value;
    const bodyMode = this.bodyMode.value;
    const bodyFormValues = this.bodyFormValues.value;
    const bodyJsonText = this.bodyJsonText.value;
    const bypassValidation = this.bypassValidation.value;
    const sending = this.sending.value;
    const responseState = this.responseState.value;
    const responseTab = this.responseTab.value;
    const snippetTab = this.snippetTab.value;
    const maskSnippetSecrets = this.maskSnippetSecrets.value;
    const copiedLabel = this.copiedLabel.value;

    // Compute effective body JSON text (synced from Form mode when active)
    const effectiveBody = (() => {
      if (!supportsBody) return { text: '', parsed: undefined, jsonError: null };
      if (bodyMode === 'form' && bodyIsObjectSchema) {
        /** @type {Record<string, any>} */
        const obj = {};
        for (const [key, fd] of Object.entries(route.schemas.body.fields)) {
          if (FORBIDDEN_KEYS.has(key)) continue;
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
    })();

    // Compute live validation issues across params, query, headers, and body
    const validation = (() => {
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

      const paramSchemaFields = route?.schemas?.params?.fields || {};
      for (const key of pathParamNames) {
        const rawVal = paramValues[key];
        const fd = paramSchemaFields[key];
        const isOptionalParam = optionalPathParams.has(key) || Boolean(fd?.optional || fd?.hasDefault);
        if (rawVal === undefined || String(rawVal).trim() === '') {
          if (!isOptionalParam) {
            paramErrors[key] = 'Path parameter is required';
            allIssues.push({ section: 'params', path: key, message: 'Path parameter is required' });
          }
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
    })();

    const cleanToken = normalizeBearerToken(authToken);
    const bearerLayer = cleanToken ? { Authorization: `Bearer ${cleanToken}` } : null;
    const mergedHeaders = mergeHeadersCaseInsensitive(globalHeaders, bearerLayer, headerValues);

    const origin =
      typeof window !== 'undefined' && window.location?.origin && window.location.origin !== 'null'
        ? window.location.origin
        : 'http://localhost:4000';

    const resolvedUrl = buildResolvedUrl({
      fullPath: route?.fullPath || '/',
      params: paramValues,
      query: queryValues,
      origin,
    });

    const snippetText =
      snippetTab === 'curl'
        ? generateCurlSnippet({
            method: route.method,
            fullUrl: resolvedUrl.fullUrl,
            headers: mergedHeaders,
            bodyText: effectiveBody.text,
            redactSecrets: maskSnippetSecrets,
          })
        : snippetTab === 'fetch'
          ? generateFetchSnippet({
              method: route.method,
              fullUrl: resolvedUrl.fullUrl,
              headers: mergedHeaders,
              bodyText: effectiveBody.text,
              redactSecrets: maskSnippetSecrets,
            })
          : generateNulweldHttpSnippet({
              method: route.method,
              pathWithQuery: resolvedUrl.pathWithQuery,
              origin,
              headers: mergedHeaders,
              bodyText: effectiveBody.text,
              redactSecrets: maskSnippetSecrets,
            });

    const handleSendRequest = async () => {
      if (!bypassValidation && !validation.ok) return;
      if (typeof fetch !== 'function') return;

      if (!isSameOriginTarget(resolvedUrl.pathWithQuery, origin)) {
        this.responseState.value = {
          ok: false,
          status: 0,
          statusText: 'Blocked',
          durationMs: 0,
          byteSize: 0,
          body: '',
          headers: [],
          error: 'Refused cross-origin Try-It-Out request (same-origin targets only).',
        };
        return;
      }

      if (this.abortController) {
        try {
          this.abortController.abort();
        } catch {
          // ignore
        }
      }
      const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
      this.abortController = controller;
      const seq = ++this.requestSeq;

      this.sending.value = true;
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
        if (seq !== this.requestSeq) return;
        const elapsedMs = (typeof performance !== 'undefined' ? performance.now() : Date.now()) - start;
        const rawText = await res.text();
        if (seq !== this.requestSeq) return;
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

        this.responseState.value = {
          ok: res.ok,
          status: res.status,
          statusText: res.statusText || '',
          durationMs: Number(elapsedMs.toFixed(1)),
          byteSize,
          body: formattedBody,
          headers: resHeaders,
          error: null,
        };
      } catch (err) {
        if (seq !== this.requestSeq || /** @type {any} */ (err)?.name === 'AbortError') return;
        const elapsedMs = (typeof performance !== 'undefined' ? performance.now() : Date.now()) - start;
        this.responseState.value = {
          ok: false,
          status: 0,
          statusText: 'Network Error',
          durationMs: Number(elapsedMs.toFixed(1)),
          byteSize: 0,
          body: '',
          headers: [],
          error: err instanceof Error ? err.message : String(err),
        };
      } finally {
        if (seq === this.requestSeq) {
          if (this.abortController === controller) {
            this.abortController = null;
          }
          this.sending.value = false;
        }
      }
    };

    /**
     * @param {string} text
     * @param {string} label
     */
    const handleCopy = async (text, label) => {
      const seq = this.requestSeq;
      const ok = await copyToClipboard(text);
      if (seq !== this.requestSeq) return;
      this.copiedLabel.value = ok ? label : 'Copy unavailable';
      if (this.copyTimer !== null) {
        clearTimeout(this.copyTimer);
        this.copyTimer = null;
      }
      if (typeof setTimeout === 'function') {
        this.copyTimer = setTimeout(() => {
          this.copyTimer = null;
          this.copiedLabel.value = '';
        }, 1800);
      }
    };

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
      h(
        NcCard,
        { bordered: true },
        h(
          'div',
          { class: 'dt-route-headline' },
          h(MethodBadge, { method: route.method }),
          h('span', { class: 'dt-route-fullpath' }, route.fullPath),
          h(NcBadge, { size: 'sm', status: 'default' }, `HTTP ${route.status ?? 200}`),
          route.version
            ? h(NcBadge, { size: 'sm', status: 'info' }, `v${Array.isArray(route.version) ? route.version.join(', v') : route.version}`)
            : null,
          route.isPublic
            ? h(NcBadge, { size: 'sm', status: 'success' }, 'Public')
            : guards.length > 0 || roles.length > 0 || permissions.length > 0 || anyPermissions.length > 0
              ? h(NcBadge, { size: 'sm', status: 'warning' }, 'Protected')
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
          h(NcChip, { size: 'sm', status: 'default' }, `${route.module} / ${route.controller}.${route.handler}`),
          ...tags.map((t) => h(NcChip, { key: `tag-${t}`, size: 'sm', status: 'info' }, `#${t}`)),
          ...roles.map((r) => h(NcChip, { key: `role-${r}`, size: 'sm', status: 'warning' }, `role:${r}`)),
          ...permissions.map((p) => h(NcChip, { key: `perm-${p}`, size: 'sm', status: 'primary' }, `perm:${p}`)),
          ...anyPermissions.map((p) => h(NcChip, { key: `anyp-${p}`, size: 'sm', status: 'primary' }, `any-perm:${p}`)),
        ),
        guards.length > 0 || interceptors.length > 0 || pipes.length > 0 || filters.length > 0
          ? h(
              'div',
              { class: 'dt-pill-row', style: { marginTop: '0.45rem' } },
              ...guards.map((g, i) => h(NcBadge, { key: `g-${i}`, size: 'sm', status: 'warning', variant: 'outline' }, `Guard: ${g}`)),
              ...interceptors.map((x, i) => h(NcBadge, { key: `i-${i}`, size: 'sm', status: 'info', variant: 'outline' }, `Interceptor: ${x}`)),
              ...pipes.map((p, i) => h(NcBadge, { key: `p-${i}`, size: 'sm', status: 'primary', variant: 'outline' }, `Pipe: ${p}`)),
              ...filters.map((f, i) => h(NcBadge, { key: `f-${i}`, size: 'sm', status: 'danger', variant: 'outline' }, `Filter: ${f}`)),
            )
          : null,
      ),

      h(
        'div',
        { class: 'dt-section-grid' },
        h(
          NcCard,
          {
            title: 'Try It Out',
            subtitle: 'Schema-driven inputs with live client-side validation',
            bordered: true,
          },
          pathParamNames.length > 0
            ? h(
                'div',
                { class: 'dt-form-group' },
                h('div', { class: 'dt-form-group-title' }, 'Path Parameters'),
                ...pathParamNames.map((key) => {
                  const baseDesc = route?.schemas?.params?.fields?.[key];
                  const isOpt = optionalPathParams.has(key);
                  const effectiveDesc = baseDesc
                    ? (isOpt && !baseDesc.optional ? { ...baseDesc, optional: true } : baseDesc)
                    : { kind: 'string', optional: isOpt };
                  return h(SchemaFieldControl, {
                    key: `param-${key}`,
                    section: 'param',
                    fieldKey: key,
                    desc: effectiveDesc,
                    value: paramValues[key] ?? '',
                    error: validation.paramErrors[key],
                    onChange: (val) => {
                      this.paramValues.value = { ...this.paramValues.peek(), [key]: val };
                    },
                  });
                }),
              )
            : null,

          queryFieldEntries.length > 0
            ? h(
                'div',
                { class: 'dt-form-group' },
                h('div', { class: 'dt-form-group-title' }, 'Query Parameters'),
                ...queryFieldEntries.map(([key, fd]) =>
                  h(SchemaFieldControl, {
                    key: `query-${key}`,
                    section: 'query',
                    fieldKey: key,
                    desc: fd,
                    value: queryValues[key] ?? '',
                    error: validation.queryErrors[key],
                    onChange: (val) => {
                      this.queryValues.value = { ...this.queryValues.peek(), [key]: val };
                    },
                  }),
                ),
              )
            : null,

          headerFieldEntries.length > 0
            ? h(
                'div',
                { class: 'dt-form-group' },
                h('div', { class: 'dt-form-group-title' }, 'Request Headers'),
                ...headerFieldEntries.map(([key, fd]) =>
                  h(SchemaFieldControl, {
                    key: `hdr-${key}`,
                    section: 'header',
                    fieldKey: key,
                    desc: fd,
                    value: headerValues[key] ?? '',
                    error: validation.headerErrors[key],
                    onChange: (val) => {
                      this.headerValues.value = { ...this.headerValues.peek(), [key]: val };
                    },
                  }),
                ),
              )
            : null,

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
                          NcButton,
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
                                    this.bodyFormValues.value = synced;
                                  }
                                } catch {
                                  // ignore invalid JSON when switching back to Form
                                }
                              }
                              this.bodyMode.value = 'form';
                            },
                          },
                          'Form',
                        )
                      : null,
                    h(
                      NcButton,
                      {
                        size: 'sm',
                        variant: bodyMode === 'json' ? 'filled' : 'ghost',
                        status: 'primary',
                        onClick: () => {
                          if (bodyMode === 'form' && effectiveBody.text) {
                            this.bodyJsonText.value = effectiveBody.text;
                          }
                          this.bodyMode.value = 'json';
                        },
                      },
                      'Raw JSON',
                    ),
                    bodyMode === 'json' && initialBodyText
                      ? h(
                          NcButton,
                          {
                            size: 'sm',
                            variant: 'ghost',
                            status: 'secondary',
                            onClick: () => {
                              this.bodyJsonText.value = initialBodyText;
                            },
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
                          section: 'body',
                          fieldKey: key,
                          desc: fd,
                          value: bodyFormValues[key] ?? '',
                          error: validation.bodyErrors[key],
                          onChange: (val) => {
                            this.bodyFormValues.value = { ...this.bodyFormValues.peek(), [key]: val };
                          },
                        }),
                      ),
                    )
                  : h('textarea', {
                      class: 'dt-code-editor',
                      'aria-label': 'Request JSON Body',
                      value: bodyJsonText,
                      placeholder: '{\n  \n}',
                      onInput: (/** @type {any} */ e) => {
                        this.bodyJsonText.value = e?.target?.value ?? '';
                      },
                    }),
              )
            : null,

          !validation.ok
            ? h(
                NcAlert,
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

          h(
            'div',
            { class: 'dt-url-preview', style: { marginBottom: '0.75rem' } },
            h('span', null, `${route.method} ${resolvedUrl.pathWithQuery}`),
          ),
          h(
            'div',
            { class: 'dt-actions-bar' },
            h(
              NcButton,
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
                onChange: (/** @type {any} */ e) => {
                  this.bypassValidation.value = Boolean(e?.target?.checked);
                },
              }),
              'Allow sending invalid payloads (test 400)',
            ),
          ),
        ),

        h(
          'div',
          { style: { display: 'flex', flexDirection: 'column', gap: 'var(--spacing-md)' } },
          h(
            NcCard,
            {
              title: 'Response Inspector',
              bordered: true,
              headerActions: responseState?.body
                ? h(
                    NcButton,
                    {
                      size: 'sm',
                      variant: 'ghost',
                      status: 'secondary',
                      onClick: () => handleCopy(responseState.body, 'response'),
                    },
                    h(NcIcon, { name: 'copy', size: 'sm' }),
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
                      NcBadge,
                      { status: statusToBadgeTone(responseState.status), size: 'md' },
                      responseState.status ? `${responseState.status} ${responseState.statusText}` : 'ERROR',
                    ),
                    h('span', { class: 'dt-stat-pill' }, `${responseState.durationMs} ms`),
                    h('span', { class: 'dt-stat-pill' }, formatByteSize(responseState.byteSize)),
                    h(
                      'div',
                      { style: { marginLeft: 'auto', display: 'inline-flex', gap: '0.25rem' } },
                      h(
                        NcButton,
                        {
                          size: 'sm',
                          variant: responseTab === 'body' ? 'filled' : 'ghost',
                          status: 'primary',
                          onClick: () => {
                            this.responseTab.value = 'body';
                          },
                        },
                        'Body',
                      ),
                      h(
                        NcButton,
                        {
                          size: 'sm',
                          variant: responseTab === 'headers' ? 'filled' : 'ghost',
                          status: 'primary',
                          onClick: () => {
                            this.responseTab.value = 'headers';
                          },
                        },
                        `Headers (${responseState.headers?.length || 0})`,
                      ),
                    ),
                  ),
                  responseState.error
                    ? h(NcAlert, { status: 'danger', title: 'Request Failed' }, responseState.error)
                    : responseTab === 'body'
                      ? h('pre', { class: 'dt-pre' }, responseState.body || '(empty response body)')
                      : h(NcTable, {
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

          h(
            NcCard,
            {
              title: 'Code Snippets',
              bordered: true,
              headerActions: h(
                'div',
                { style: { display: 'inline-flex', alignItems: 'center', gap: '0.35rem' } },
                h(
                  NcButton,
                  {
                    size: 'sm',
                    variant: 'ghost',
                    status: maskSnippetSecrets ? 'secondary' : 'warning',
                    'aria-pressed': maskSnippetSecrets ? 'true' : 'false',
                    onClick: () => {
                      this.maskSnippetSecrets.value = !this.maskSnippetSecrets.peek();
                    },
                  },
                  maskSnippetSecrets ? 'Reveal Secrets' : 'Mask Secrets',
                ),
                h(
                  NcButton,
                  {
                    size: 'sm',
                    variant: 'outline',
                    status: 'primary',
                    onClick: () => handleCopy(snippetText, 'snippet'),
                  },
                  h(NcIcon, { name: 'copy', size: 'sm' }),
                  copiedLabel === 'snippet' ? 'Copied!' : 'Copy',
                ),
              ),
            },
            h(
              'div',
              { class: 'dt-pill-row', style: { marginBottom: '0.6rem', marginTop: 0 } },
              h(
                NcButton,
                {
                  size: 'sm',
                  variant: snippetTab === 'http' ? 'filled' : 'ghost',
                  status: 'primary',
                  onClick: () => {
                    this.snippetTab.value = 'http';
                  },
                },
                '@nulweld/http',
              ),
              h(
                NcButton,
                {
                  size: 'sm',
                  variant: snippetTab === 'fetch' ? 'filled' : 'ghost',
                  status: 'primary',
                  onClick: () => {
                    this.snippetTab.value = 'fetch';
                  },
                },
                'fetch',
              ),
              h(
                NcButton,
                {
                  size: 'sm',
                  variant: snippetTab === 'curl' ? 'filled' : 'ghost',
                  status: 'primary',
                  onClick: () => {
                    this.snippetTab.value = 'curl';
                  },
                },
                'curl',
              ),
            ),
            h('pre', { class: 'dt-pre' }, snippetText),
          ),

          route?.schemas?.response
            ? h(
                NcCard,
                { title: 'Response Schema', bordered: true },
                h('pre', { class: 'dt-pre' }, JSON.stringify(route.schemas.response, null, 2)),
              )
            : null,
        ),
      ),
    );
  }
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
export class ApiExplorerTab extends Component {
  search = signal('');
  methodFilter = signal('ALL');
  selectedRouteId = signal(/** @type {string | null} */ (null));
  collapsedModules = signal(/** @type {Record<string, boolean>} */ ({}));
  internalToken = signal(safeSessionGet(AUTH_TOKEN_KEY, ''));
  internalHeadersText = signal(safeSessionGet(AUTH_HEADERS_KEY, ''));

  onInit() {
    const routes = Array.isArray(this.props?.manifest?.routes) ? this.props.manifest.routes : [];
    this.selectedRouteId.value = routes[0]?.id || null;
  }

  render() {
    const {
      manifest,
      authToken: controlledToken,
      onTokenChange: controlledOnTokenChange,
      customHeadersText: controlledHeaders,
      onCustomHeadersChange: controlledOnHeadersChange,
    } = this.props || {};

    const routes = Array.isArray(manifest?.routes) ? manifest.routes : [];
    const personas = Array.isArray(manifest?.personas) ? manifest.personas : [];

    const search = this.search.value;
    const methodFilter = this.methodFilter.value;
    const selectedRouteId = this.selectedRouteId.value;
    const collapsedModules = this.collapsedModules.value;

    const authToken = controlledToken !== undefined ? controlledToken : this.internalToken.value;
    const customHeadersText = controlledHeaders !== undefined ? controlledHeaders : this.internalHeadersText.value;

    const handleTokenChange = (/** @type {string} */ val) => {
      if (controlledOnTokenChange) {
        controlledOnTokenChange(val);
      } else {
        this.internalToken.value = val;
        safeSessionSet(AUTH_TOKEN_KEY, val);
      }
    };
    const handleCustomHeadersChange = (/** @type {string} */ val) => {
      if (controlledOnHeadersChange) {
        controlledOnHeadersChange(val);
      } else {
        this.internalHeadersText.value = val;
        safeSessionSet(AUTH_HEADERS_KEY, val);
      }
    };

    const globalHeaders = parseCustomHeaders(customHeadersText);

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
    const filteredGroups = [];
    for (const [mName, cMap] of modMap.entries()) {
      const controllers = [];
      let count = 0;
      for (const [cName, list] of cMap.entries()) {
        controllers.push({ name: cName, routes: list });
        count += list.length;
      }
      filteredGroups.push({ module: mName, count, controllers });
    }

    const selectedRoute = routes.length ? routes.find((r) => r.id === selectedRouteId) || routes[0] : null;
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
        h(
          'aside',
          { class: 'dt-sidebar', 'aria-label': 'API Route Tree' },
          h(
            'div',
            { class: 'dt-sidebar-search' },
            h(NcInput, {
              size: 'sm',
              value: search,
              placeholder: 'Filter routes, controllers, tags, perms...',
              'aria-label': 'Filter routes',
              onInput: (/** @type {any} */ e) => {
                this.search.value = e?.target?.value ?? '';
              },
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
                    onClick: () => {
                      this.methodFilter.value = m;
                    },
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
                        onClick: () => {
                          const prev = this.collapsedModules.peek();
                          this.collapsedModules.value = {
                            ...prev,
                            [group.module]: !prev[group.module],
                          };
                        },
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
                                  onClick: () => {
                                    this.selectedRouteId.value = r.id;
                                  },
                                },
                                h(
                                  'div',
                                  { class: 'dt-route-row-top' },
                                  h(MethodBadge, { method: r.method }),
                                  h('span', { class: 'dt-route-path', title: r.fullPath }, r.fullPath),
                                  r.isPublic
                                    ? h(NcBadge, { size: 'sm', status: 'success' }, 'Pub')
                                    : isProtected
                                      ? h(NcIcon, { name: 'shield', size: 'sm', status: 'warning' })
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
                NcAlert,
                { status: 'info', title: 'No routes registered' },
                'Register controllers via defineController() or @Controller() to explore and test routes here.',
              ),
        ),
      ),
    );
  }
}

// ============================================================================
// Tab 2 — ORM Entity & Relation Graph
// ============================================================================

/**
 * Tab 2 — ORM Entity & Relation Graph View.
 * @param {{ orm: any }} props
 */
export class OrmGraphTab extends Component {
  selectedEntity = signal(/** @type {string | null} */ (null));
  filterText = signal('');
  showMigrations = signal(false);

  render() {
    const { orm } = this.props || {};
    const entities = Array.isArray(orm?.entities) ? orm.entities : [];
    const relations = Array.isArray(orm?.relations) ? orm.relations : [];
    const migrations = orm?.migrations || { available: false, applied: [], pending: [], total: 0, upToDate: true };

    const selectedEntity = this.selectedEntity.value;
    const filterText = this.filterText.value;
    const showMigrations = this.showMigrations.value;

    const layout = computeOrmGraphLayout(entities, relations);

    const q = filterText.trim().toLowerCase();
    const filteredEntities = !q
      ? entities
      : entities.filter((e) => {
          const hay = [
            e.name,
            e.table,
            ...(e.columns || []).map((c) => `${c.propertyName} ${c.columnName} ${c.kind}`),
          ]
            .join(' ')
            .toLowerCase();
          return hay.includes(q);
        });

    if (entities.length === 0 && !orm?.dataSource) {
      return h(
        'div',
        { class: 'dt-page' },
        h(
          NcAlert,
          { status: 'info', title: 'No @nulweld/orm DataSource Detected' },
          'Import OrmModule.forRoot(...) in your AppModule or pass { dataSource } to DevToolsModule.forRoot() to inspect entities, column flags, relation edges, and migration status.',
        ),
      );
    }

    return h(
      'div',
      { class: 'dt-page' },
      h(
        'div',
        { class: 'dt-summary-strip' },
        h(NcBadge, { status: 'primary', size: 'md' }, `DataSource: ${orm.dataSource || 'default'}`),
        h(NcBadge, { status: 'info', size: 'md' }, `Dialect: ${orm.dialect || 'unknown'}`),
        h(NcBadge, { status: 'default', size: 'md' }, `${entities.length} Entities`),
        h(NcBadge, { status: 'default', size: 'md' }, `${relations.length} Relations`),
        h(
          NcBadge,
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
          NcButton,
          {
            size: 'sm',
            variant: 'outline',
            status: 'secondary',
            style: { marginLeft: 'auto' },
            onClick: () => {
              this.showMigrations.value = !this.showMigrations.peek();
            },
          },
          showMigrations ? 'Hide Migrations' : 'Migration Status',
        ),
      ),

      showMigrations
        ? h(
            NcCard,
            { title: 'Migration Status', bordered: true },
            h(
              'div',
              { class: 'dt-section-grid' },
              h(
                'div',
                null,
                h('div', { class: 'dt-form-group-title' }, `Applied (${migrations.applied?.length || 0})`),
                h(NcTable, {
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
                h(NcTable, {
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

      entities.length > 0
        ? h(
            NcCard,
            {
              title: 'Entity & Relation Graph',
              subtitle: 'Click an entity node to highlight its 1:1, N:1, 1:N, and N:M relation edges',
              bordered: true,
              headerActions: selectedEntity
                ? h(
                    NcButton,
                    {
                      size: 'sm',
                      variant: 'ghost',
                      status: 'secondary',
                      onClick: () => {
                        this.selectedEntity.value = null;
                      },
                    },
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
                ...layout.nodes.map((node) => {
                  const isSelected = selectedEntity === node.name;
                  return h(
                    'g',
                    {
                      key: node.name,
                      class: `dt-svg-node${isSelected ? ' is-selected' : ''}`,
                      style: { cursor: 'pointer' },
                      onClick: () => {
                        const cur = this.selectedEntity.peek();
                        this.selectedEntity.value = cur === node.name ? null : node.name;
                      },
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

      h(
        'div',
        { style: { maxWidth: '360px' } },
        h(NcInput, {
          size: 'sm',
          value: filterText,
          placeholder: 'Filter entities, tables, or columns...',
          'aria-label': 'Filter ORM entities',
          onInput: (/** @type {any} */ e) => {
            this.filterText.value = e?.target?.value ?? '';
          },
        }),
      ),

      h(
        'div',
        { class: 'dt-cards-grid' },
        ...filteredEntities.map((ent) => {
          const isSelected = selectedEntity === ent.name;
          return h(
            NcCard,
            {
              key: ent.name,
              title: ent.name,
              subtitle: ent.schema ? `${ent.schema}.${ent.table}` : `table: ${ent.table}`,
              status: isSelected ? 'primary' : undefined,
              bordered: true,
              headerActions: h(
                'div',
                { class: 'dt-flag-list' },
                ent.softDelete ? h(NcBadge, { size: 'sm', status: 'warning' }, 'Soft Delete') : null,
                ent.versioned ? h(NcBadge, { size: 'sm', status: 'info' }, 'Versioned') : null,
              ),
            },
            h(NcTable, {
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
                      col.primary ? h(NcBadge, { size: 'sm', status: 'primary' }, 'PK') : null,
                      col.isForeignKey
                        ? h(
                            NcBadge,
                            { size: 'sm', status: 'info' },
                            col.references ? `FK -> ${col.references.table}.${col.references.column}` : 'FK',
                          )
                        : null,
                      col.unique ? h(NcBadge, { size: 'sm', status: 'success' }, 'UNIQUE') : null,
                      col.nullable
                        ? h(NcBadge, { size: 'sm', status: 'default' }, 'NULL')
                        : h(NcBadge, { size: 'sm', status: 'default', variant: 'outline' }, 'NOT NULL'),
                      col.indexed ? h(NcBadge, { size: 'sm', status: 'info', variant: 'outline' }, 'IDX') : null,
                      col.softDelete || col.isDeletedAt
                        ? h(NcBadge, { size: 'sm', status: 'warning' }, 'SOFT DEL')
                        : null,
                      col.version || col.isVersion
                        ? h(NcBadge, { size: 'sm', status: 'warning', variant: 'outline' }, 'VER')
                        : null,
                      col.autoIncrement || col.generated
                        ? h(NcBadge, { size: 'sm', status: 'default' }, col.generated || 'AUTO')
                        : null,
                      col.select === false
                        ? h(NcBadge, { size: 'sm', status: 'danger' }, 'HIDDEN')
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
                        NcChip,
                        {
                          key: `${ent.name}.${rel.propertyName}`,
                          size: 'sm',
                          status: rel.isOwning ? 'primary' : 'default',
                          onClick: () => {
                            if (rel.targetName) this.selectedEntity.value = rel.targetName;
                          },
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
                        NcBadge,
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
export class DiInspectorTab extends Component {
  search = signal('');
  selectedModule = signal(/** @type {string | null} */ (null));
  showCore = signal(true);

  onInit() {
    this.selectedModule.value = this.props?.di?.rootModule || null;
  }

  render() {
    const { di } = this.props || {};
    const allModules = Array.isArray(di?.modules) ? di.modules : [];
    const allEdges = Array.isArray(di?.edges) ? di.edges : [];
    const summary = di?.summary || {
      moduleCount: allModules.length,
      globalModuleCount: 0,
      providerCount: 0,
      controllerCount: 0,
      scopes: { SINGLETON: 0, REQUEST: 0, TRANSIENT: 0 },
    };

    const search = this.search.value;
    const selectedModule = this.selectedModule.value;
    const showCore = this.showCore.value;

    const q = search.trim().toLowerCase();
    const visibleModules = allModules.filter((m) => {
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

    const layout = computeDiGraphLayout(visibleModules, allEdges, di?.rootModule || null);

    return h(
      'div',
      { class: 'dt-page' },
      h(
        'div',
        { class: 'dt-summary-strip' },
        di?.rootModule
          ? h(NcBadge, { status: 'primary', size: 'md' }, `Root: ${di.rootModule}`)
          : null,
        h(NcBadge, { status: 'default', size: 'md' }, `${summary.moduleCount} Modules`),
        h(NcBadge, { status: 'info', size: 'md' }, `${summary.globalModuleCount} Global`),
        h(NcBadge, { status: 'default', size: 'md' }, `${summary.controllerCount} Controllers`),
        h(NcBadge, { status: 'primary', variant: 'outline', size: 'sm' }, `SINGLETON: ${summary.scopes?.SINGLETON || 0}`),
        h(NcBadge, { status: 'warning', variant: 'outline', size: 'sm' }, `REQUEST: ${summary.scopes?.REQUEST || 0}`),
        h(NcBadge, { status: 'info', variant: 'outline', size: 'sm' }, `TRANSIENT: ${summary.scopes?.TRANSIENT || 0}`),
        h(
          'label',
          { class: 'dt-muted', style: { marginLeft: 'auto', display: 'inline-flex', alignItems: 'center', gap: '0.35rem', cursor: 'pointer' } },
          h('input', {
            type: 'checkbox',
            checked: showCore,
            onChange: (/** @type {any} */ e) => {
              this.showCore.value = Boolean(e?.target?.checked);
            },
          }),
          'Show ResolveCoreModule',
        ),
      ),

      visibleModules.length > 0
        ? h(
            NcCard,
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
                      onClick: () => {
                        const cur = this.selectedModule.peek();
                        this.selectedModule.value = cur === node.name ? null : node.name;
                      },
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

      h(
        'div',
        { style: { maxWidth: '360px' } },
        h(NcInput, {
          size: 'sm',
          value: search,
          placeholder: 'Filter modules, providers, scopes, controllers...',
          'aria-label': 'Filter DI modules',
          onInput: (/** @type {any} */ e) => {
            this.search.value = e?.target?.value ?? '';
          },
        }),
      ),

      h(
        'div',
        { class: 'dt-cards-grid' },
        ...visibleModules.map((mod) => {
          const isRoot = mod.name === di?.rootModule;
          const isSelected = selectedModule === mod.name;
          return h(
            NcCard,
            {
              key: mod.id || mod.name,
              title: mod.name,
              subtitle: mod.id || undefined,
              status: isSelected ? 'primary' : undefined,
              bordered: true,
              headerActions: h(
                'div',
                { class: 'dt-flag-list' },
                isRoot ? h(NcBadge, { size: 'sm', status: 'primary' }, 'ROOT') : null,
                mod.global ? h(NcBadge, { size: 'sm', status: 'info' }, 'GLOBAL') : null,
              ),
            },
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
                        NcChip,
                        {
                          key: `imp-${imp}`,
                          size: 'sm',
                          status: 'default',
                          onClick: () => {
                            this.selectedModule.value = imp;
                          },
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
                      h(NcBadge, { key: `exp-${exp}`, size: 'sm', status: 'success', variant: 'outline' }, exp),
                    ),
                  )
                : h('span', { class: 'dt-muted' }, 'None (encapsulated)'),
            ),
            mod.controllers && mod.controllers.length > 0
              ? h(
                  'div',
                  { class: 'dt-form-group' },
                  h('div', { class: 'dt-form-group-title' }, `Controllers (${mod.controllers.length})`),
                  h(
                    'div',
                    { class: 'dt-pill-row' },
                    ...mod.controllers.map((c, idx) =>
                      h(NcChip, { key: `ctrl-${c.name}-${idx}`, size: 'sm', status: 'primary' }, `${c.name} (${c.prefix})`),
                    ),
                  ),
                )
              : null,
            h(
              'div',
              null,
              h('div', { class: 'dt-form-group-title' }, `Providers (${mod.providers?.length || 0})`),
              h(NcTable, {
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
                    render: (/** @type {any} */ p) => h(NcBadge, { size: 'sm', status: scopeBadgeStatus(p.scope) }, p.scope),
                  },
                  {
                    key: 'exported',
                    label: 'Visibility',
                    render: (/** @type {any} */ p) =>
                      h(
                        NcBadge,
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
export class DevToolsApp extends Component {
  themeSvc = inject(THEME_TOKEN, { optional: true }) ?? null;
  cfg = { ...readDomConfig(), ...(this.props?.config || {}) };

  activeTab = signal(/** @type {'api' | 'orm' | 'di'} */ (this.props?.initialTab || 'api'));
  manifest = signal(this.props?.initialManifest || null);
  loading = signal(!this.props?.initialManifest);
  error = signal(/** @type {string | null} */ (null));
  authRequired = signal(false);
  authToken = signal(safeSessionGet(AUTH_TOKEN_KEY, ''));
  customHeadersText = signal(safeSessionGet(AUTH_HEADERS_KEY, ''));
  localTheme = signal(
    (() => {
      const saved = safeLocalGet(THEME_STORAGE_KEY, '');
      return saved === 'dark' || saved === 'default'
        ? saved
        : this.cfg.defaultTheme === 'dark'
          ? 'dark'
          : 'default';
    })(),
  );
  manifestSeq = 0;
  /** @type {AbortController | null} */
  manifestAbort = null;

  /** @param {string} [overrideToken] */
  loadManifest = async (overrideToken) => {
    if (typeof fetch !== 'function') return;
    if (!isSameOriginTarget(this.cfg.manifestPath)) {
      this.error.value = 'Refused cross-origin manifest URL.';
      this.loading.value = false;
      return;
    }

    if (this.manifestAbort) {
      try {
        this.manifestAbort.abort();
      } catch {
        // ignore
      }
    }
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    this.manifestAbort = controller;
    const seq = ++this.manifestSeq;

    batch(() => {
      this.loading.value = true;
      this.error.value = null;
      this.authRequired.value = false;
    });
    try {
      const effectiveToken = normalizeBearerToken(
        typeof overrideToken === 'string'
          ? overrideToken
          : (this.authToken.peek() || safeSessionGet(AUTH_TOKEN_KEY, '')),
      );
      /** @type {Record<string, string>} */
      const headers = { accept: 'application/json' };
      if (effectiveToken) {
        headers.Authorization = `Bearer ${effectiveToken}`;
      }
      const res = await fetch(this.cfg.manifestPath, {
        headers,
        credentials: 'same-origin',
        signal: controller?.signal,
      });
      if (seq !== this.manifestSeq) return;
      if (!res.ok) {
        if (res.status === 401 || res.status === 403) {
          this.authRequired.value = true;
        }
        throw new Error(`Failed to fetch manifest (${res.status} ${res.statusText})`);
      }
      const data = await res.json();
      if (seq !== this.manifestSeq) return;
      this.manifest.value = data;
    } catch (err) {
      if (seq !== this.manifestSeq || /** @type {any} */ (err)?.name === 'AbortError') return;
      this.error.value = err instanceof Error ? err.message : String(err);
    } finally {
      if (seq === this.manifestSeq) {
        if (this.manifestAbort === controller) {
          this.manifestAbort = null;
        }
        this.loading.value = false;
      }
    }
  };

  afterViewInit() {
    const localTheme = this.localTheme.peek();
    const currentTheme = this.themeSvc ? this.themeSvc.theme.peek() : localTheme;
    if (this.themeSvc && currentTheme !== localTheme) {
      this.themeSvc.setTheme(localTheme);
    } else {
      applyThemeClass(currentTheme);
    }
    if (!this.props?.initialManifest) {
      this.loadManifest();
    }
    return () => {
      this.manifestSeq += 1;
      if (this.manifestAbort) {
        try {
          this.manifestAbort.abort();
        } catch {
          // ignore
        }
        this.manifestAbort = null;
      }
    };
  }

  render() {
    const activeTab = this.activeTab.value;
    const manifest = this.manifest.value;
    const loading = this.loading.value;
    const error = this.error.value;
    const authRequired = this.authRequired.value;
    const authToken = this.authToken.value;
    const customHeadersText = this.customHeadersText.value;
    const localTheme = this.localTheme.value;

    const handleTokenChange = (/** @type {string} */ val) => {
      this.authToken.value = val;
      safeSessionSet(AUTH_TOKEN_KEY, val);
    };
    const handleCustomHeadersChange = (/** @type {string} */ val) => {
      this.customHeadersText.value = val;
      safeSessionSet(AUTH_HEADERS_KEY, val);
    };

    const currentTheme = this.themeSvc ? this.themeSvc.theme.value : localTheme;
    const isDark = currentTheme === 'dark';

    const handleToggleTheme = () => {
      const next = isDark ? 'default' : 'dark';
      safeLocalSet(THEME_STORAGE_KEY, next);
      this.localTheme.value = next;
      if (this.themeSvc) {
        this.themeSvc.setTheme(next);
      } else {
        applyThemeClass(next);
      }
    };

    const portalTitle = manifest?.meta?.title || this.cfg.title || 'Nulweld API Explorer';
    const routeCount = manifest?.routes?.length ?? 0;
    const entityCount = manifest?.orm?.entities?.length ?? 0;
    const moduleCount = manifest?.di?.modules?.length ?? 0;

    return h(
      'div',
      { class: `dt-shell ${isDark ? 'nc-theme-dark' : 'nc-theme-default'}` },
      h(
        NcNavbar,
        { position: 'sticky', class: 'dt-navbar' },
        h(
          NcNavbarBrand,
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
            ? h(NcBadge, { size: 'sm', status: 'info' }, manifest.meta.environment)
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
              onClick: () => {
                this.activeTab.value = 'api';
              },
            },
            h(NcIcon, { name: 'globe', size: 'sm' }),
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
              onClick: () => {
                this.activeTab.value = 'orm';
              },
            },
            h(NcIcon, { name: 'layers', size: 'sm' }),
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
              onClick: () => {
                this.activeTab.value = 'di';
              },
            },
            h(NcIcon, { name: 'cube', size: 'sm' }),
            h('span', null, 'DI Inspector'),
            h('span', { class: 'dt-nav-count' }, String(moduleCount)),
          ),
        ),
        h(NcNavbarSpacer, null),
        h(
          NcNavbarActions,
          { class: 'dt-header-actions' },
          h(
            NcButton,
            {
              size: 'sm',
              variant: 'ghost',
              status: 'secondary',
              'aria-label': 'Refresh manifest',
              onClick: () => this.loadManifest(),
            },
            h(NcIcon, { name: 'refresh', size: 'sm' }),
            'Refresh',
          ),
          h(
            NcButton,
            {
              size: 'sm',
              variant: 'outline',
              status: 'secondary',
              'aria-label': isDark ? 'Switch to Fluent Light theme' : 'Switch to Fluent Dark theme',
              onClick: handleToggleTheme,
            },
            h(NcIcon, { name: isDark ? 'sun' : 'moon', size: 'sm' }),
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
              h(NcSpinner, { size: 'lg', status: 'primary', message: 'Introspecting Nulweld Server...' }),
            )
          : error
            ? h(
                'div',
                { class: 'dt-page' },
                h(
                  NcAlert,
                  {
                    status: 'danger',
                    title: authRequired ? 'Authentication required to load introspection manifest' : 'Failed to load introspection manifest',
                    action: 'Retry',
                    onAction: () => this.loadManifest(),
                  },
                  error,
                ),
                authRequired
                  ? h(
                      NcCard,
                      {
                        title: 'Authenticate DevTools Session',
                        subtitle: 'This DevTools endpoint is protected by a guard. Provide a Bearer JWT token to fetch the manifest.',
                        bordered: true,
                        style: { maxWidth: '520px', marginTop: '0.75rem' },
                      },
                      h(
                        NcField,
                        { label: 'Authorization Bearer Token' },
                        h(NcInput, {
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
                          NcButton,
                          {
                            size: 'sm',
                            status: 'primary',
                            onClick: () => this.loadManifest(authToken),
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
  app.use(nulweldComponents({ theme: initialTheme, stylesHref: null }));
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
