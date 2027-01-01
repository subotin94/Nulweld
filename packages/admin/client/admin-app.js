/**
 * `@nulweld/admin` — Browser-only Fluent Admin SPA Client.
 * - Zero Node built-in imports, zero external CDNs, zero dynamic code evaluation.
 * - 100% XSS-safe DOM rendering (`createElement` + `textContent`; zero raw HTML injection).
 * - Supports Light/Dark Fluent theme switching, Bearer token + cookie auth,
 *   RBAC-aware controls, searchable/sortable/filterable/paginated CRUD tables,
 *   relation pickers, schema-validated create/edit drawer, soft-delete trash & restore,
 *   row/bulk actions with confirmation dialogs, and dynamic custom cell/input/page components.
 */

const TOKEN_STORAGE_KEY = 'nulweld-admin-bearer-token';
const THEME_STORAGE_KEY = 'nulweld-admin-theme';

/** @type {Map<string, Promise<any>>} */
const extensionModuleCache = new Map();

/**
 * Safely read an own property from a plain map/object without falling through to `Object.prototype`
 * (preventing string FKs like `'toString'` or `'constructor'` from colliding with inherited keys).
 * @param {any} map
 * @param {string} key
 * @returns {any}
 */
function getOwn(map, key) {
  return map && typeof map === 'object' && Object.prototype.hasOwnProperty.call(map, key) ? map[key] : undefined;
}

/**
 * Safely look up a resolved relation label entry by column name and foreign-key value.
 * @param {any} relationLabels
 * @param {string} colName
 * @param {any} fkVal
 * @returns {any}
 */
function lookupRelationLabel(relationLabels, colName, fkVal) {
  if (fkVal === null || fkVal === undefined) return undefined;
  const colMap = getOwn(relationLabels, colName);
  return getOwn(colMap, String(fkVal));
}

/**
 * Create an XSS-safe Nulweld rounded `#5BA3E6` badge SVG logo element via pure DOM APIs.
 * @param {number} [size=26]
 * @returns {SVGSVGElement | HTMLSpanElement}
 */
function createNulweldLogoSvg(size = 26) {
  if (typeof document.createElementNS !== 'function') {
    return el('span', { className: 'ra-brand-badge', textContent: 'N' });
  }
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('viewBox', '0 0 512 512');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('aria-hidden', 'true');
  const rect = document.createElementNS(ns, 'rect');
  rect.setAttribute('width', '512');
  rect.setAttribute('height', '512');
  rect.setAttribute('rx', '96');
  rect.setAttribute('fill', '#5BA3E6');
  svg.appendChild(rect);
  const group = document.createElementNS(ns, 'g');
  group.setAttribute('transform', 'translate(96 96) scale(7.2727)');
  const paths = [
    'M2 8.8L12.2 24V43H2V8.8Z',
    'M2 1H13.8L42 43H30.2L2 1Z',
    'M31.8 1H42V35.2L31.8 20V1Z',
  ];
  for (const d of paths) {
    const p = document.createElementNS(ns, 'path');
    p.setAttribute('d', d);
    p.setAttribute('fill', '#FFFFFF');
    group.appendChild(p);
  }
  svg.appendChild(group);
  return svg;
}

/**
 * Create a DOM element safely using pure DOM APIs.
 * @template {keyof HTMLElementTagNameMap} K
 * @param {K} tag
 * @param {Record<string, any>} [props]
 * @param {...(Node | string | null | undefined | false)} children
 * @returns {HTMLElementTagNameMap[K]}
 */
function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'className') {
      node.className = String(v);
    } else if (k === 'textContent') {
      node.textContent = String(v);
    } else if (k === 'dataset' && typeof v === 'object') {
      for (const [dk, dv] of Object.entries(v)) {
        node.dataset[dk] = String(dv);
      }
    } else if (k.startsWith('on') && typeof v === 'function') {
      node.addEventListener(k.slice(2).toLowerCase(), v);
    } else if (k in node && k !== 'type' && k !== 'list') {
      /** @type {any} */ (node)[k] = v;
    } else {
      node.setAttribute(k, v === true ? '' : String(v));
    }
  }
  for (const child of children.flat()) {
    if (child === null || child === undefined || child === false) continue;
    node.appendChild(typeof child === 'string' ? document.createTextNode(child) : child);
  }
  return node;
}

/**
 * Validate a custom component module path before calling dynamic `import()`.
 * Allows only same-origin relative paths (`/` or `./`) with no control chars,
 * no schemes, and no raw, encoded, or double-encoded traversal sequences.
 * @param {string} url
 * @returns {string | null}
 */
export function sanitizeComponentUrl(url) {
  if (typeof url !== 'string') return null;
  const trimmed = url.trim();
  if (!trimmed) return null;
  if (/[\x00-\x1f\x7f]/.test(trimmed)) return null;
  if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed) || trimmed.startsWith('//')) return null;
  if (!trimmed.startsWith('/') && !trimmed.startsWith('./')) return null;
  if (trimmed.includes('\\') || trimmed.includes('\0') || /%(?:2e|2f|5c|00|25)/i.test(trimmed)) {
    return null;
  }

  let cur = trimmed;
  for (let pass = 0; pass < 4; pass++) {
    let next;
    try {
      next = decodeURIComponent(cur);
    } catch {
      return null;
    }
    if (
      /[\x00-\x1f\x7f]/.test(next) ||
      next.includes('\\') ||
      next.startsWith('//') ||
      /^[a-z][a-z0-9+.-]*:/i.test(next) ||
      next.split(/[?#]/, 1)[0].split('/').some((seg) => seg === '..')
    ) {
      return null;
    }
    if (next === cur) break;
    cur = next;
  }

  return trimmed;
}

/**
 * Safe `sessionStorage` read/write/remove helpers.
 * @param {string} key
 */
function safeSessionGet(key) {
  try {
    return typeof sessionStorage !== 'undefined' ? sessionStorage.getItem(key) : null;
  } catch {
    return null;
  }
}

/** @param {string} key @param {string} val */
function safeSessionSet(key, val) {
  try {
    if (typeof sessionStorage !== 'undefined') sessionStorage.setItem(key, val);
  } catch {
    // ignore storage quota/privacy errors
  }
}

/** @param {string} key */
function safeSessionRemove(key) {
  try {
    if (typeof sessionStorage !== 'undefined') sessionStorage.removeItem(key);
  } catch {
    // ignore
  }
}

/** @param {string} key */
function safeLocalGet(key) {
  try {
    return typeof localStorage !== 'undefined' ? localStorage.getItem(key) : null;
  } catch {
    return null;
  }
}

/** @param {string} key @param {string} val */
function safeLocalSet(key, val) {
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem(key, val);
  } catch {
    // ignore
  }
}

/**
 * Format an ISO/Date value into `YYYY-MM-DD` for `<input type="date">`.
 * @param {any} value
 * @returns {string}
 */
export function toDateInputValue(value) {
  if (value === null || value === undefined || value === '') return '';
  if (typeof value === 'string') {
    const trimmed = value.trim();
    const datePrefix = /^(\d{4}-\d{2}-\d{2})(?:$|[T ])/.exec(trimmed);
    if (datePrefix) return datePrefix[1];
  }
  const dt = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(dt.getTime())) return '';
  return dt.toISOString().slice(0, 10);
}

/**
 * Format an ISO/Date timestamp into a local `YYYY-MM-DDTHH:mm` string for `<input type="datetime-local">`.
 * @param {any} value
 * @returns {string}
 */
export function toDateTimeLocalValue(value) {
  if (value === null || value === undefined || value === '') return '';
  const dt = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(dt.getTime())) return '';
  const pad = (n) => String(n).padStart(2, '0');
  return `${dt.getFullYear()}-${pad(dt.getMonth() + 1)}-${pad(dt.getDate())}T${pad(dt.getHours())}:${pad(dt.getMinutes())}`;
}

/**
 * Convert a `<input type="datetime-local">` local string (`YYYY-MM-DDTHH:mm`) back to an ISO-8601 UTC timestamp.
 * @param {string} rawVal
 * @returns {string | null}
 */
export function fromDateTimeLocalValue(rawVal) {
  if (rawVal === null || rawVal === undefined) return null;
  const trimmed = String(rawVal).trim();
  if (!trimmed) return null;
  const dt = new Date(trimmed);
  if (Number.isNaN(dt.getTime())) return null;
  return dt.toISOString();
}

/**
 * Resolve a validated same-origin component URL (`/…` or `./…`) cleanly against `basePath`
 * and `window.location.origin` so `./` extension modules resolve relative to the Admin mount path
 * rather than `/assets/admin-app.js`.
 * @param {string} rawUrl
 * @param {string} [basePath='']
 * @returns {string | null}
 */
export function resolveExtensionModuleUrl(rawUrl, basePath = '') {
  const safeUrl = sanitizeComponentUrl(rawUrl);
  if (!safeUrl) return null;
  let resolvedPath = safeUrl;
  if (safeUrl.startsWith('./')) {
    const cleanBase = String(basePath || '').replace(/\/+$/, '');
    resolvedPath = `${cleanBase}/${safeUrl.slice(2)}`.replace(/\/{2,}/g, '/');
    if (!resolvedPath.startsWith('/')) resolvedPath = `/${resolvedPath}`;
  }
  const origin =
    typeof window !== 'undefined' && window.location?.origin && window.location.origin !== 'null'
      ? window.location.origin
      : '';
  if (origin) {
    try {
      const parsed = new URL(resolvedPath, origin);
      if (parsed.origin !== origin) return null;
      return parsed.href;
    } catch {
      return null;
    }
  }
  return resolvedPath;
}

/**
 * Dynamically import an allowed custom cell/input/page module (cached; rejected imports are evicted so retries work).
 * @param {string} rawUrl
 * @param {(url: string) => Promise<any>} [importer]
 * @param {string} [basePath='']
 */
export async function loadExtensionModule(rawUrl, importer, basePath = '') {
  const resolvedUrl = resolveExtensionModuleUrl(rawUrl, basePath);
  if (!resolvedUrl) {
    throw new Error(`Refused to load unsafe extension module URL: "${String(rawUrl)}"`);
  }
  if (extensionModuleCache.has(resolvedUrl)) {
    return extensionModuleCache.get(resolvedUrl);
  }
  const loadPromise = Promise.resolve()
    .then(() => (importer ? importer(resolvedUrl) : import(resolvedUrl)))
    .catch((err) => {
      extensionModuleCache.delete(resolvedUrl);
      throw err;
    });
  extensionModuleCache.set(resolvedUrl, loadPromise);
  return loadPromise;
}

/**
 * Mount a dynamically loaded extension module into `container` safely.
 * Supports:
 * - Default export function `(props, container)` returning a DOM Node/string or mounting directly
 * - Default export object `{ render(container, props) }` (preserving `this` binding and `(container, props)` arg order)
 * - Named export `render(props, container)`
 * @param {HTMLElement} container
 * @param {string} moduleUrl
 * @param {Record<string, any>} props
 * @param {(url: string) => Promise<any>} [importer]
 * @param {string} [basePath='']
 */
export async function mountExtensionComponent(container, moduleUrl, props, importer, basePath = '') {
  const mod = await loadExtensionModule(moduleUrl, importer, basePath);
  let output;
  if (typeof mod?.default === 'function') {
    output = await mod.default(props, container);
  } else if (mod?.default && typeof mod.default.render === 'function') {
    output = await mod.default.render(container, props);
  } else if (typeof mod?.render === 'function') {
    output = await mod.render(props, container);
  } else {
    throw new Error(`Extension "${moduleUrl}" must export a default function or render() function.`);
  }
  const isDomNode =
    (typeof Node !== 'undefined' && output instanceof Node) ||
    Boolean(output && typeof output === 'object' && typeof output.nodeType === 'number');
  if (isDomNode) {
    container.replaceChildren(output);
  } else if (typeof output === 'string') {
    container.textContent = output;
  }
}

/**
 * Format a cell value cleanly into plain text.
 * Preserves calendar dates (`col.kind === 'date'`) via `toDateInputValue` to prevent
 * off-by-one timezone shifts on `YYYY-MM-DD` / offset-aware date strings.
 * @param {any} value
 * @param {any} col
 */
export function formatDisplayValue(value, col) {
  if (value === null || value === undefined) return '—';
  if (typeof value === 'boolean') return value ? 'Yes' : 'No';
  if (col && col.kind === 'date') {
    const formattedDate = toDateInputValue(value);
    if (formattedDate) return formattedDate;
  }
  if (col && (col.kind === 'timestamp' || col.kind === 'datetime')) {
    const dt = new Date(value);
    if (!Number.isNaN(dt.getTime())) {
      return dt.toLocaleString();
    }
  }
  if (typeof value === 'object') {
    try {
      return JSON.stringify(value);
    } catch {
      return '[Object]';
    }
  }
  return String(value);
}

/**
 * Create a browser Admin API client targeting `<basePath>/api`.
 * @param {string} basePath
 */
export function createAdminApiClient(basePath) {
  const prefix = basePath === '/' ? '' : String(basePath || '').replace(/\/+$/, '');

  async function request(method, subPath, body, opts = {}) {
    const upperMethod = String(method || 'GET').toUpperCase();
    /** @type {Record<string, string>} */
    const headers = { Accept: 'application/json' };
    if (upperMethod !== 'GET' && upperMethod !== 'HEAD') {
      headers['X-Nulweld-Admin'] = '1';
    }
    const token = safeSessionGet(TOKEN_STORAGE_KEY);
    if (token) {
      const cleaned = token.trim().replace(/^(?:Bearer\s+)+/i, '').trim();
      if (cleaned) headers.Authorization = `Bearer ${cleaned}`;
    }
    /** @type {RequestInit} */
    const init = {
      method: upperMethod,
      credentials: 'same-origin',
      headers,
    };
    if (opts && opts.signal) {
      init.signal = opts.signal;
    }
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
    const res = await fetch(`${prefix}/api${subPath}`, init);
    const text = await res.text();
    let json = null;
    if (text) {
      try {
        json = JSON.parse(text);
      } catch {
        json = null;
      }
    }
    if (!res.ok) {
      const err = new Error(json?.detail || json?.title || `HTTP ${res.status}`);
      /** @type {any} */ (err).status = res.status;
      /** @type {any} */ (err).problem = json;
      /** @type {any} */ (err).issues = Array.isArray(json?.issues) ? json.issues : [];
      throw err;
    }
    return json;
  }

  return {
    getMeta: (opts) => request('GET', '/meta', undefined, opts),
    list(slug, params = {}, opts = {}) {
      const qs = new URLSearchParams();
      for (const [k, v] of Object.entries(params)) {
        if (v === undefined || v === null || v === '') continue;
        qs.set(k, String(v));
      }
      const queryStr = qs.toString();
      return request('GET', `/resources/${encodeURIComponent(slug)}${queryStr ? `?${queryStr}` : ''}`, undefined, opts);
    },
    getOne: (slug, id, withDeleted = false, opts = {}) =>
      request(
        'GET',
        `/resources/${encodeURIComponent(slug)}/${encodeURIComponent(String(id))}${withDeleted ? '?withDeleted=true' : ''}`,
        undefined,
        opts
      ),
    create: (slug, data) => request('POST', `/resources/${encodeURIComponent(slug)}`, data),
    update: (slug, id, data) =>
      request('PATCH', `/resources/${encodeURIComponent(slug)}/${encodeURIComponent(String(id))}`, data),
    remove: (slug, id) =>
      request('DELETE', `/resources/${encodeURIComponent(slug)}/${encodeURIComponent(String(id))}`),
    restore: (slug, id) =>
      request('POST', `/resources/${encodeURIComponent(slug)}/${encodeURIComponent(String(id))}/restore`),
    runAction: (slug, actionId, body) =>
      request('POST', `/resources/${encodeURIComponent(slug)}/actions/${encodeURIComponent(actionId)}`, body),
  };
}

/**
 * Mount the Nulweld UI Fluent Admin SPA into `rootEl`.
 * @param {HTMLElement} rootEl
 * @param {{ title?: string, basePath?: string }} config
 */
export function mountAdminApp(rootEl, config) {
  const basePath = config.basePath ?? '/admin';
  const api = createAdminApiClient(basePath);

  const state = {
    theme: safeLocalGet(THEME_STORAGE_KEY) === 'dark' ? 'dark' : 'light',
    meta: /** @type {any} */ (null),
    authError: /** @type {string | null} */ (null),
    activeType: /** @type {'resource' | 'page' | null} */ (null),
    activeId: /** @type {string | null} */ (null),
    page: 1,
    pageSize: 25,
    search: '',
    sortBy: '',
    sortDir: 'ASC',
    withDeleted: false,
    onlyDeleted: false,
    filters: /** @type {Record<string, string>} */ ({}),
    listData: /** @type {any} */ (null),
    loading: false,
    selectedIds: new Set(),
    drawer: /** @type {{ mode: 'create' | 'edit', record: Record<string, any> | null } | null} */ (null),
    confirmModal: /** @type {{ title: string, message: string, variant?: string, onConfirm: () => Promise<void> } | null} */ (null),
    toasts: /** @type {Array<{ id: number, message: string, variant: string }>} */ ([]),
  };

  let toastSeq = 0;
  /** @type {Map<number, ReturnType<typeof setTimeout>>} */
  const toastTimers = new Map();
  let searchTimer = null;
  let listRequestSeq = 0;
  let metaRequestSeq = 0;
  let drawerRequestSeq = 0;
  /** @type {AbortController | null} */
  let listAbortController = null;
  /** @type {AbortController | null} */
  let drawerAbortController = null;
  /** @type {Set<AbortController>} */
  const relationAbortControllers = new Set();
  let disposed = false;

  // Mounted resource DOM slots so list updates & theme toggles NEVER destroy search focus or open drawer edits
  /** @type {string | null} */
  let mountedResourceSlug = null;
  /** @type {HTMLElement | null} */
  let resourceDataSlot = null;
  /** @type {HTMLElement | null} */
  let resourceSubtitleEl = null;
  /** @type {HTMLButtonElement | null} */
  let themeToggleBtn = null;

  function clearRelationPickerControllers() {
    for (const ctrl of relationAbortControllers) {
      try {
        ctrl.abort();
      } catch {
        // ignore
      }
    }
    relationAbortControllers.clear();
  }

  function clearPendingDrawerWork() {
    if (drawerAbortController) {
      try {
        drawerAbortController.abort();
      } catch {
        // ignore
      }
      drawerAbortController = null;
    }
    drawerRequestSeq += 1;
    clearRelationPickerControllers();
  }

  function clearAllToastTimers() {
    for (const timer of toastTimers.values()) {
      clearTimeout(timer);
    }
    toastTimers.clear();
  }

  function closeDrawer() {
    clearPendingDrawerWork();
    state.drawer = null;
    renderOverlays();
  }

  function clearPendingListWork() {
    if (searchTimer) {
      clearTimeout(searchTimer);
      searchTimer = null;
    }
    if (listAbortController) {
      try {
        listAbortController.abort();
      } catch {
        // ignore
      }
      listAbortController = null;
    }
    listRequestSeq += 1;
    clearPendingDrawerWork();
  }

  function resetUserState(authMessage = null) {
    clearPendingListWork();
    metaRequestSeq += 1;
    state.meta = null;
    state.authError = authMessage;
    state.activeType = null;
    state.activeId = null;
    state.page = 1;
    state.pageSize = 25;
    state.search = '';
    state.sortBy = '';
    state.sortDir = 'ASC';
    state.withDeleted = false;
    state.onlyDeleted = false;
    state.filters = {};
    state.listData = null;
    state.loading = false;
    state.selectedIds.clear();
    state.drawer = null;
    state.confirmModal = null;
    mountedResourceSlug = null;
    resourceDataSlot = null;
    resourceSubtitleEl = null;
    renderOverlays();
  }

  function applyTheme() {
    if (typeof document !== 'undefined' && document.documentElement?.classList) {
      document.documentElement.classList.toggle('nc-theme-dark', state.theme === 'dark');
      document.documentElement.classList.toggle('nc-theme-default', state.theme !== 'dark');
    }
    safeLocalSet(THEME_STORAGE_KEY, state.theme);
  }
  applyTheme();

  function dismissToast(id) {
    const timer = toastTimers.get(id);
    if (timer !== undefined) {
      clearTimeout(timer);
      toastTimers.delete(id);
    }
    state.toasts = state.toasts.filter((t) => t.id !== id);
    renderToasts();
  }

  function addToast(message, variant = 'info') {
    if (disposed) return;
    const id = ++toastSeq;
    state.toasts.push({ id, message: String(message), variant });
    renderToasts();
    const timer = setTimeout(() => {
      toastTimers.delete(id);
      if (disposed) return;
      state.toasts = state.toasts.filter((t) => t.id !== id);
      renderToasts();
    }, 4500);
    toastTimers.set(id, timer);
  }

  function getActiveResource() {
    if (state.activeType !== 'resource' || !state.meta) return null;
    return state.meta.resources.find((r) => r.slug === state.activeId) || null;
  }

  function getActivePage() {
    if (state.activeType !== 'page' || !state.meta) return null;
    return state.meta.pages.find((p) => p.id === state.activeId) || null;
  }

  async function loadMeta() {
    const seq = ++metaRequestSeq;
    state.loading = true;
    state.authError = null;
    try {
      const meta = await api.getMeta();
      if (disposed || seq !== metaRequestSeq) return;
      state.meta = meta;
      state.pageSize = meta.defaultPageSize || 25;

      // Pick initial view: first custom page or first viewable resource
      const firstViewable = meta.resources.find((r) => r.permissions?.canView);
      if (meta.pages && meta.pages.length > 0 && !state.activeId) {
        state.activeType = 'page';
        state.activeId = meta.pages[0].id;
      } else if (firstViewable && !state.activeId) {
        selectResource(firstViewable.slug, false);
      }

      if (state.activeType === 'resource' && state.activeId) {
        render();
        await loadList();
      } else {
        state.loading = false;
        render();
      }
    } catch (err) {
      if (disposed || seq !== metaRequestSeq) return;
      const status = /** @type {any} */ (err)?.status;
      if (status === 401 || status === 403) {
        resetUserState(err.message || 'Authentication required');
      } else {
        state.loading = false;
        state.authError = err.message || 'Failed to load admin metadata';
      }
      render();
    }
  }

  function selectResource(slug, shouldLoad = true) {
    clearPendingListWork();
    const res = state.meta?.resources?.find((r) => r.slug === slug);
    state.activeType = 'resource';
    state.activeId = slug;
    state.page = 1;
    state.search = '';
    state.filters = {};
    state.withDeleted = false;
    state.onlyDeleted = false;
    state.selectedIds.clear();
    state.listData = null;
    state.sortBy = res?.defaultSort?.field || res?.primaryKey || '';
    state.sortDir = res?.defaultSort?.dir || 'ASC';
    state.drawer = null;
    mountedResourceSlug = null;
    resourceDataSlot = null;
    resourceSubtitleEl = null;
    renderOverlays();
    if (shouldLoad) {
      render();
      loadList();
    }
  }

  function selectPage(pageId) {
    clearPendingListWork();
    state.activeType = 'page';
    state.activeId = pageId;
    state.drawer = null;
    mountedResourceSlug = null;
    resourceDataSlot = null;
    resourceSubtitleEl = null;
    renderOverlays();
    render();
  }

  function updateResourceDataView() {
    const res = getActiveResource();
    if (!res) return;
    if (mountedResourceSlug === res.slug && resourceDataSlot) {
      const data = state.listData || { items: [], total: 0, page: 1, pageSize: state.pageSize, totalPages: 1, relationLabels: {} };
      if (resourceSubtitleEl) {
        resourceSubtitleEl.textContent =
          res.description || `${data.total} record${data.total === 1 ? '' : 's'} · table "${res.table}"`;
      }
      resourceDataSlot.replaceChildren(...buildResourceDataNodes(res));
      return;
    }
    render();
  }

  async function loadList(allowPageRetry = true) {
    const res = getActiveResource();
    if (!res) return;

    if (listAbortController) {
      try {
        listAbortController.abort();
      } catch {
        // ignore
      }
    }
    const seq = ++listRequestSeq;
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    listAbortController = controller;

    state.loading = true;
    state.selectedIds.clear();
    updateResourceDataView();

    let shouldRefetchClampedPage = false;

    try {
      /** @type {Record<string, any>} */
      const params = {
        page: state.page,
        pageSize: state.pageSize,
        sortBy: state.sortBy,
        sortDir: state.sortDir,
      };
      if (state.search.trim()) params.search = state.search.trim();
      if (state.withDeleted) params.withDeleted = 'true';
      if (state.onlyDeleted) params.onlyDeleted = 'true';
      for (const [k, v] of Object.entries(state.filters)) {
        if (v !== '' && v !== undefined && v !== null) {
          params[`filter[${k}]`] = v;
        }
      }
      const nextData = await api.list(res.slug, params, controller ? { signal: controller.signal } : {});
      if (disposed || seq !== listRequestSeq) return;
      state.listData = nextData;
      if (nextData && typeof nextData.totalPages === 'number') {
        const maxPage = Math.max(1, nextData.totalPages);
        if (state.page > maxPage) {
          state.page = maxPage;
          if (
            allowPageRetry &&
            Array.isArray(nextData.items) &&
            nextData.items.length === 0 &&
            Number(nextData.total) > 0
          ) {
            shouldRefetchClampedPage = true;
          }
        }
      }
    } catch (err) {
      if (disposed || seq !== listRequestSeq || /** @type {any} */ (err)?.name === 'AbortError') return;
      addToast(err.message || 'Failed to load records', 'danger');
    } finally {
      if (!disposed && seq === listRequestSeq) {
        if (listAbortController === controller) {
          listAbortController = null;
        }
        state.loading = false;
        if (!shouldRefetchClampedPage) {
          updateResourceDataView();
        }
      }
    }

    if (shouldRefetchClampedPage && !disposed && seq === listRequestSeq) {
      await loadList(false);
    }
  }

  function openConfirm(title, message, onConfirm, variant = 'danger') {
    state.confirmModal = { title, message, onConfirm, variant };
    renderOverlays();
  }

  async function handleDelete(res, record) {
    const pkVal = record[res.primaryKey];
    const msg = res.softDelete
      ? `Move ${res.singularLabel} "${pkVal}" to trash? You can restore it later.`
      : `Permanently delete ${res.singularLabel} "${pkVal}"? This cannot be undone.`;
    openConfirm(`Delete ${res.singularLabel}`, msg, async () => {
      await api.remove(res.slug, pkVal);
      addToast(`${res.singularLabel} deleted`, 'success');
      await loadList();
    }, 'danger');
  }

  async function handleRestore(res, record) {
    const pkVal = record[res.primaryKey];
    try {
      await api.restore(res.slug, pkVal);
      addToast(`${res.singularLabel} restored`, 'success');
      await loadList();
    } catch (err) {
      addToast(err.message || 'Restore failed', 'danger');
    }
  }

  async function handleAction(res, action, idsOrId, withDeleted = false) {
    const exec = async () => {
      /** @type {Record<string, any>} */
      const payload = action.scope === 'bulk' ? { ids: idsOrId } : { id: idsOrId };
      if (withDeleted && action.allowDeleted) {
        payload.withDeleted = true;
      }
      await api.runAction(res.slug, action.id, payload);
      addToast(`Action "${action.label}" completed`, 'success');
      await loadList();
    };
    if (action.confirm) {
      openConfirm(action.label, action.confirm, exec, action.variant || 'primary');
    } else {
      try {
        await exec();
      } catch (err) {
        addToast(err.message || 'Action failed', 'danger');
      }
    }
  }

  // --------------------------------------------------------------------------
  // Rendering helpers (100% safe DOM API)
  // --------------------------------------------------------------------------

  const overlayHost = el('div', { className: 'ra-overlays' });
  const toastHost = el('div', { className: 'ra-toast-stack', role: 'status', 'aria-live': 'polite' });

  function renderToasts() {
    toastHost.replaceChildren(
      ...state.toasts.map((t) =>
        el(
          'div',
          { className: `ra-toast is-${t.variant}` },
          el('span', { textContent: t.message }),
          el('button', {
            type: 'button',
            className: 'ra-btn ra-btn-ghost ra-btn-sm',
            textContent: '×',
            onClick: () => {
              dismissToast(t.id);
            },
          })
        )
      )
    );
  }

  function renderAuthScreen() {
    mountedResourceSlug = null;
    resourceDataSlot = null;
    resourceSubtitleEl = null;

    const tokenInput = el('input', {
      type: 'password',
      className: 'ra-input',
      placeholder: 'Paste Bearer JWT token…',
      value: safeSessionGet(TOKEN_STORAGE_KEY) || '',
    });

    const authThemeBtn = el('button', {
      type: 'button',
      className: 'ra-btn',
      textContent: state.theme === 'dark' ? 'Light Theme' : 'Dark Theme',
      onClick: () => {
        state.theme = state.theme === 'dark' ? 'light' : 'dark';
        applyTheme();
        authThemeBtn.textContent = state.theme === 'dark' ? 'Light Theme' : 'Dark Theme';
      },
    });

    const form = el(
      'form',
      {
        className: 'ra-card ra-auth-card',
        onSubmit: async (e) => {
          e.preventDefault();
          const val = tokenInput.value.trim();
          if (val) safeSessionSet(TOKEN_STORAGE_KEY, val);
          else safeSessionRemove(TOKEN_STORAGE_KEY);
          await loadMeta();
        },
      },
      el('div', { className: 'ra-brand' }, el('span', { className: 'ra-brand-badge' }, createNulweldLogoSvg(26)), el('span', { textContent: config.title || 'Nulweld Admin' })),
      el('p', { className: 'ra-header-subtitle', textContent: state.authError || 'Sign in to access the Admin database panel.' }),
      el(
        'div',
        { className: 'ra-field' },
        el('label', { className: 'ra-field-label', textContent: 'Authorization Bearer Token' }),
        tokenInput,
        el('span', { className: 'ra-field-hint', textContent: 'Stored in sessionStorage for this browser tab. Cookie sessions are sent automatically.' })
      ),
      el(
        'div',
        { className: 'ra-header-actions' },
        el('button', { type: 'submit', className: 'ra-btn ra-btn-primary', textContent: 'Connect' }),
        authThemeBtn
      )
    );

    rootEl.className = '';
    rootEl.replaceChildren(el('div', { className: 'ra-auth-screen' }, form), toastHost);
  }

  function renderDrawer() {
    if (!state.drawer) return null;
    const res = getActiveResource();
    if (!res) return null;

    const { mode, record } = state.drawer;
    /** @type {Record<string, any>} */
    const formValues = {};
    /** @type {Set<string>} */
    const dirtyFields = new Set();
    /** @type {Map<string, HTMLElement>} */
    const errorNodes = new Map();
    const generalError = el('div', { className: 'ra-field-error' });

    const editableCols = res.columns.filter((c) => {
      if (mode === 'create' && c.readOnly) return false;
      if (c.isDeletedAt) return false;
      return true;
    });

    const schemaDesc = mode === 'create' ? res.schema?.create : res.schema?.update;
    const requiredSet = new Set(Array.isArray(schemaDesc?.required) ? schemaDesc.required : []);

    const formBody = el('div', { className: 'ra-drawer-body' }, generalError);

    for (const col of editableCols) {
      const isDisabled = col.readOnly || (mode === 'edit' && col.primary);
      let initialVal = mode === 'edit' && record ? record[col.name] : (col.defaultValue ?? '');
      if (!isDisabled) {
        if (mode === 'edit' && record) {
          formValues[col.name] = record[col.name];
        } else if (col.defaultValue !== undefined) {
          formValues[col.name] = col.defaultValue;
        } else if (col.widget === 'checkbox') {
          formValues[col.name] = false;
          initialVal = false;
        } else if (col.widget === 'select' && Array.isArray(col.options) && col.options.length > 0 && !col.nullable) {
          formValues[col.name] = col.options[0].value;
          initialVal = col.options[0].value;
        } else {
          formValues[col.name] = undefined;
        }
      }

      const errEl = el('span', { className: 'ra-field-error' });
      errorNodes.set(col.name, errEl);

      const labelEl = el(
        'label',
        { className: 'ra-field-label' },
        el('span', { textContent: col.label || col.name }),
        mode === 'create' && requiredSet.has(col.name) ? el('span', { className: 'ra-field-req', textContent: '*' }) : null,
        isDisabled ? el('span', { className: 'ra-badge', textContent: 'Read-only' }) : null
      );

      let inputEl;

      if (col.inputComponent && !isDisabled) {
        const host = el('div', { className: 'ra-custom-input-host' });
        mountExtensionComponent(
          host,
          col.inputComponent,
          {
            name: col.name,
            value: formValues[col.name],
            column: col,
            record,
            resource: res,
            mode,
            disabled: isDisabled,
            onChange: (nextVal) => {
              formValues[col.name] = nextVal;
              dirtyFields.add(col.name);
            },
          },
          undefined,
          state.meta?.basePath || basePath
        ).catch(() => {
          host.replaceChildren(
            el('input', {
              type: 'text',
              className: 'ra-input',
              value: initialVal ?? '',
              onInput: (e) => {
                formValues[col.name] = e.target.value;
                dirtyFields.add(col.name);
              },
            })
          );
        });
        inputEl = host;
      } else if (col.widget === 'relation' && col.relation?.targetSlug && !isDisabled) {
        const selectEl = el(
          'select',
          {
            className: 'ra-select',
            onChange: (e) => {
              formValues[col.name] = e.target.value === '' ? null : e.target.value;
              dirtyFields.add(col.name);
            },
          },
          el('option', { value: '', textContent: col.nullable ? '— None —' : `Select ${col.relation.targetLabel || col.name}…` })
        );
        const initialRelLabel =
          initialVal !== null && initialVal !== undefined && initialVal !== ''
            ? (lookupRelationLabel(state.drawer?.relationLabels, col.name, initialVal)?.label ||
              lookupRelationLabel(state.listData?.relationLabels, col.name, initialVal)?.label ||
              String(initialVal))
            : null;
        if (initialVal !== null && initialVal !== undefined && initialVal !== '') {
          selectEl.appendChild(el('option', { value: String(initialVal), textContent: initialRelLabel, selected: true }));
        }
        const relController = typeof AbortController !== 'undefined' ? new AbortController() : null;
        if (relController) {
          relationAbortControllers.add(relController);
        }
        api
          .list(col.relation.targetSlug, { pageSize: 100 }, relController ? { signal: relController.signal } : {})
          .then((relRes) => {
            if (disposed || relController?.signal?.aborted || !state.drawer) return;
            const targetResMeta = (state.meta?.resources || []).find((r) => r.slug === col.relation.targetSlug);
            const targetPk = targetResMeta?.primaryKey || (relRes.items?.[0] ? Object.keys(relRes.items[0])[0] : 'id');
            const targetValueKey = col.relation.targetReferencedColumn || targetPk;
            const displayField = col.relation.targetDisplayField || targetResMeta?.displayField || targetValueKey;
            const currentSelected = dirtyFields.has(col.name) ? formValues[col.name] : initialVal;
            const hasCurrentSelected =
              currentSelected !== null && currentSelected !== undefined && currentSelected !== '';
            const relItems = (relRes.items || []).filter(
              (item) => item[targetValueKey] !== null && item[targetValueKey] !== undefined
            );
            const foundCurrent =
              hasCurrentSelected && relItems.some((item) => String(item[targetValueKey]) === String(currentSelected));
            const preservedLabel =
              hasCurrentSelected && !foundCurrent
                ? (lookupRelationLabel(state.drawer?.relationLabels, col.name, currentSelected)?.label ||
                  lookupRelationLabel(state.listData?.relationLabels, col.name, currentSelected)?.label ||
                  String(currentSelected))
                : null;
            const preservedOption =
              hasCurrentSelected && !foundCurrent
                ? el('option', {
                    value: String(currentSelected),
                    textContent: preservedLabel,
                    selected: true,
                  })
                : null;
            selectEl.replaceChildren(
              el('option', { value: '', textContent: col.nullable ? '— None —' : `Select ${col.relation.targetLabel || col.name}…` }),
              ...(preservedOption ? [preservedOption] : []),
              ...relItems.map((item) => {
                const optionVal = item[targetValueKey];
                const text = item[displayField] !== undefined ? String(item[displayField]) : String(optionVal);
                return el('option', {
                  value: String(optionVal),
                  textContent: text,
                  selected: String(optionVal) === String(currentSelected ?? ''),
                });
              })
            );
          })
          .catch(() => {})
          .finally(() => {
            if (relController) relationAbortControllers.delete(relController);
          });
        inputEl = selectEl;
      } else if (col.widget === 'checkbox') {
        const cb = el('input', {
          type: 'checkbox',
          checked: Boolean(initialVal),
          disabled: isDisabled,
          onChange: (e) => {
            formValues[col.name] = Boolean(e.target.checked);
            dirtyFields.add(col.name);
          },
        });
        inputEl = el('label', { className: 'ra-toggle-label' }, cb, el('span', { textContent: col.placeholder || 'Enabled' }));
      } else if (col.widget === 'select' && Array.isArray(col.options)) {
        const selectedVal = formValues[col.name] !== undefined ? formValues[col.name] : initialVal;
        inputEl = el(
          'select',
          {
            className: 'ra-select',
            disabled: isDisabled,
            onChange: (e) => {
              const rawSelected = e.target.value;
              if (rawSelected === '') {
                formValues[col.name] = col.nullable ? null : '';
              } else {
                const matchedOpt = col.options.find((opt) => String(opt.value) === rawSelected);
                formValues[col.name] = matchedOpt !== undefined ? matchedOpt.value : rawSelected;
              }
              dirtyFields.add(col.name);
            },
          },
          col.nullable ? el('option', { value: '', textContent: '— None —' }) : null,
          ...col.options.map((opt) =>
            el('option', {
              value: String(opt.value),
              textContent: String(opt.label),
              selected: String(opt.value) === String(selectedVal ?? ''),
            })
          )
        );
      } else if (col.widget === 'textarea' || col.widget === 'json') {
        const strVal =
          col.widget === 'json' && initialVal && typeof initialVal === 'object'
            ? JSON.stringify(initialVal, null, 2)
            : (initialVal ?? '');
        inputEl = el('textarea', {
          className: 'ra-textarea',
          disabled: isDisabled,
          placeholder: col.placeholder || (col.widget === 'json' ? '{}' : ''),
          value: String(strVal),
          onInput: (e) => {
            formValues[col.name] = e.target.value;
            dirtyFields.add(col.name);
          },
        });
      } else {
        const inputType =
          col.widget === 'number'
            ? 'number'
            : col.widget === 'email'
              ? 'email'
              : col.widget === 'url'
                ? 'url'
                : col.widget === 'date'
                  ? 'date'
                  : col.widget === 'datetime'
                    ? 'datetime-local'
                    : 'text';
        let displayVal = initialVal ?? '';
        if (inputType === 'datetime-local' && displayVal) {
          displayVal = toDateTimeLocalValue(displayVal);
        } else if (inputType === 'date' && displayVal) {
          displayVal = toDateInputValue(displayVal);
        }
        inputEl = el('input', {
          type: inputType,
          className: 'ra-input',
          disabled: isDisabled,
          placeholder: col.placeholder || '',
          value: String(displayVal),
          maxLength: col.length || undefined,
          step: col.kind === 'float' || col.kind === 'decimal' ? 'any' : undefined,
          onInput: (e) => {
            formValues[col.name] = e.target.value;
            dirtyFields.add(col.name);
          },
        });
      }

      formBody.appendChild(
        el(
          'div',
          { className: 'ra-field' },
          labelEl,
          inputEl,
          col.helpText ? el('span', { className: 'ra-field-hint', textContent: col.helpText }) : null,
          errEl
        )
      );
    }

    const submitBtn = el('button', {
      type: 'submit',
      className: 'ra-btn ra-btn-primary',
      textContent: mode === 'create' ? `Create ${res.singularLabel}` : 'Save Changes',
    });

    const form = el(
      'form',
      {
        className: 'ra-drawer',
        onSubmit: async (e) => {
          e.preventDefault();
          generalError.textContent = '';
          for (const node of errorNodes.values()) node.textContent = '';

          /** @type {Record<string, any>} */
          const payload = {};
          let hasClientErrors = false;

          for (const col of editableCols) {
            if (col.readOnly || (mode === 'edit' && col.primary)) continue;
            // On PATCH, submit ONLY dirty (user-modified) fields so untouched columns are never re-sent or shifted
            if (mode === 'edit' && !dirtyFields.has(col.name)) continue;

            let rawVal = formValues[col.name];
            if (mode === 'create' && requiredSet.has(col.name) && (rawVal === undefined || rawVal === '' || rawVal === null)) {
              const node = errorNodes.get(col.name);
              if (node) node.textContent = `${col.label || col.name} is required`;
              hasClientErrors = true;
              continue;
            }
            if (rawVal === undefined) continue;

            if ((rawVal === '' || rawVal === null) && col.nullable) {
              payload[col.name] = null;
              continue;
            }
            if (col.widget === 'datetime') {
              if (rawVal === '' || rawVal === null) {
                if (col.nullable) payload[col.name] = null;
                continue;
              }
              const iso = fromDateTimeLocalValue(String(rawVal));
              if (!iso) {
                const node = errorNodes.get(col.name);
                if (node) node.textContent = 'Must be a valid date & time';
                hasClientErrors = true;
              } else {
                payload[col.name] = iso;
              }
            } else if (col.widget === 'json' && typeof rawVal === 'string') {
              if (rawVal.trim() === '') {
                payload[col.name] = col.nullable ? null : {};
              } else {
                try {
                  payload[col.name] = JSON.parse(rawVal);
                } catch {
                  const node = errorNodes.get(col.name);
                  if (node) node.textContent = 'Must be valid JSON';
                  hasClientErrors = true;
                }
              }
            } else if (col.kind === 'boolean') {
              if (typeof rawVal === 'boolean') {
                payload[col.name] = rawVal;
              } else if (rawVal === '' || rawVal === null) {
                if (col.nullable) payload[col.name] = null;
              } else {
                const lower = String(rawVal).trim().toLowerCase();
                if (lower === 'true' || lower === '1') {
                  payload[col.name] = true;
                } else if (lower === 'false' || lower === '0') {
                  payload[col.name] = false;
                } else {
                  const node = errorNodes.get(col.name);
                  if (node) node.textContent = 'Must be true or false';
                  hasClientErrors = true;
                }
              }
            } else if (col.kind === 'int' || col.kind === 'float') {
              if (rawVal === '' || rawVal === null) continue;
              const num = Number(rawVal);
              if (!Number.isFinite(num) || (col.kind === 'int' && !Number.isInteger(num))) {
                const node = errorNodes.get(col.name);
                if (node) node.textContent = col.kind === 'int' ? 'Must be an integer' : 'Must be a valid number';
                hasClientErrors = true;
              } else {
                payload[col.name] = num;
              }
            } else {
              payload[col.name] = rawVal;
            }
          }

          if (hasClientErrors) return;

          if (mode === 'edit' && Object.keys(payload).length === 0) {
            generalError.textContent = 'No changes to save.';
            return;
          }

          if (mode === 'edit' && res.versioned && record) {
            const versionCol = (res.columns || []).find((c) => c.isVersion);
            if (versionCol && record[versionCol.name] !== undefined && record[versionCol.name] !== null) {
              payload[versionCol.name] = record[versionCol.name];
            }
          }

          submitBtn.disabled = true;
          try {
            if (mode === 'create') {
              await api.create(res.slug, payload);
              addToast(`${res.singularLabel} created`, 'success');
            } else {
              await api.update(res.slug, record[res.primaryKey], payload);
              addToast(`${res.singularLabel} updated`, 'success');
            }
            closeDrawer();
            await loadList();
          } catch (err) {
            const issues = /** @type {any} */ (err)?.issues || [];
            if (issues.length > 0) {
              for (const iss of issues) {
                const fieldKey = Array.isArray(iss.path) && iss.path.length > 0 ? String(iss.path[0]) : null;
                const node = fieldKey ? errorNodes.get(fieldKey) : null;
                if (node) node.textContent = iss.message || 'Invalid value';
                else generalError.textContent = iss.message || err.message;
              }
            } else {
              generalError.textContent = err.message || 'Save failed';
            }
          } finally {
            submitBtn.disabled = false;
          }
        },
      },
      el(
        'div',
        { className: 'ra-drawer-header' },
        el('h3', {
          className: 'ra-drawer-title',
          textContent: mode === 'create' ? `New ${res.singularLabel}` : `Edit ${res.singularLabel} #${record?.[res.primaryKey] ?? ''}`,
        }),
        el('button', {
          type: 'button',
          className: 'ra-btn ra-btn-ghost ra-btn-sm',
          textContent: '×',
          onClick: () => {
            closeDrawer();
          },
        })
      ),
      formBody,
      el(
        'div',
        { className: 'ra-drawer-footer' },
        el('button', {
          type: 'button',
          className: 'ra-btn',
          textContent: 'Cancel',
          onClick: () => {
            closeDrawer();
          },
        }),
        submitBtn
      )
    );

    return el(
      'div',
      {
        className: 'ra-backdrop',
        onClick: (e) => {
          if (e.target === e.currentTarget) {
            closeDrawer();
          }
        },
      },
      form
    );
  }

  function renderConfirmModal() {
    if (!state.confirmModal) return null;
    const { title, message, onConfirm, variant } = state.confirmModal;
    const confirmBtn = el('button', {
      type: 'button',
      className: `ra-btn ra-btn-${variant === 'danger' ? 'danger' : 'primary'}`,
      textContent: 'Confirm',
      onClick: async () => {
        confirmBtn.disabled = true;
        try {
          await onConfirm();
          state.confirmModal = null;
          renderOverlays();
        } catch (err) {
          addToast(err.message || 'Operation failed', 'danger');
          confirmBtn.disabled = false;
        }
      },
    });

    return el(
      'div',
      {
        className: 'ra-modal-overlay',
        role: 'dialog',
        'aria-modal': 'true',
      },
      el(
        'div',
        { className: 'ra-modal' },
        el('div', { className: 'ra-modal-header', textContent: title }),
        el('div', { className: 'ra-modal-body', textContent: message }),
        el(
          'div',
          { className: 'ra-modal-actions' },
          el('button', {
            type: 'button',
            className: 'ra-btn',
            textContent: 'Cancel',
            onClick: () => {
              state.confirmModal = null;
              renderOverlays();
            },
          }),
          confirmBtn
        )
      )
    );
  }

  function renderOverlays() {
    clearRelationPickerControllers();
    overlayHost.replaceChildren(renderDrawer() || document.createComment('no-drawer'), renderConfirmModal() || document.createComment('no-modal'));
  }

  function buildResourceDataNodes(res) {
    const rowActions = (res.actions || []).filter((a) => a.scope === 'row');
    const bulkActions = (res.actions || []).filter((a) => a.scope === 'bulk');
    const anyBulkAllowsDeleted = bulkActions.some((a) => a.allowDeleted);
    const data = state.listData || { items: [], total: 0, page: 1, pageSize: state.pageSize, totalPages: 1, relationLabels: {} };
    const items = Array.isArray(data.items) ? data.items : [];
    const colMap = new Map(res.columns.map((c) => [c.name, c]));
    const visibleListCols = res.listColumns.map((name) => colMap.get(name)).filter(Boolean);

    const selectableItems = items.filter((r) => {
      const isDel = Boolean(res.deletedAtField && r[res.deletedAtField]);
      return !isDel || anyBulkAllowsDeleted;
    });
    const selectedHasDeleted = items.some(
      (r) => state.selectedIds.has(r[res.primaryKey]) && Boolean(res.deletedAtField && r[res.deletedAtField])
    );

    // Bulk action bar
    const bulkBar =
      bulkActions.length > 0 && state.selectedIds.size > 0
        ? el(
            'div',
            { className: 'ra-bulk-bar' },
            el('span', { textContent: `${state.selectedIds.size} selected` }),
            el(
              'div',
              { className: 'ra-toolbar-group' },
              ...bulkActions
                .filter((act) => !selectedHasDeleted || act.allowDeleted)
                .map((act) =>
                  el('button', {
                    type: 'button',
                    className: `ra-btn ra-btn-sm ${act.variant === 'danger' ? 'ra-btn-danger' : 'ra-btn-primary'}`,
                    textContent: act.label,
                    onClick: () => handleAction(res, act, Array.from(state.selectedIds), selectedHasDeleted),
                  })
                )
            )
          )
        : null;

    // Table header
    const showCheckboxCol = bulkActions.length > 0;
    const showActionCol = res.permissions.canEdit || res.permissions.canDelete || res.permissions.canRestore || rowActions.length > 0;

    const theadRow = el(
      'tr',
      {},
      showCheckboxCol
        ? el(
            'th',
            {},
            el('input', {
              type: 'checkbox',
              'aria-label': 'Select all rows',
              checked: selectableItems.length > 0 && selectableItems.every((r) => state.selectedIds.has(r[res.primaryKey])),
              onChange: (e) => {
                if (e.target.checked) selectableItems.forEach((r) => state.selectedIds.add(r[res.primaryKey]));
                else state.selectedIds.clear();
                updateResourceDataView();
              },
            })
          )
        : null,
      ...visibleListCols.map((col) => {
        const isSorted = state.sortBy === col.name;
        const sortMarker = isSorted ? (state.sortDir === 'DESC' ? ' ↓' : ' ↑') : '';
        return el('th', {
          className: `${col.sortable ? 'is-sortable' : ''} ${isSorted ? 'is-sorted' : ''}`.trim(),
          textContent: `${col.label || col.name}${sortMarker}`,
          onClick: col.sortable
            ? () => {
                if (state.sortBy === col.name) {
                  state.sortDir = state.sortDir === 'ASC' ? 'DESC' : 'ASC';
                } else {
                  state.sortBy = col.name;
                  state.sortDir = 'ASC';
                }
                loadList();
              }
            : undefined,
        });
      }),
      showActionCol ? el('th', { textContent: 'Actions' }) : null
    );

    const tbody = el('tbody');
    if (state.loading) {
      tbody.appendChild(
        el('tr', {}, el('td', { colSpan: visibleListCols.length + (showCheckboxCol ? 1 : 0) + (showActionCol ? 1 : 0), className: 'ra-empty', textContent: 'Loading records…' }))
      );
    } else if (items.length === 0) {
      tbody.appendChild(
        el('tr', {}, el('td', { colSpan: visibleListCols.length + (showCheckboxCol ? 1 : 0) + (showActionCol ? 1 : 0), className: 'ra-empty', textContent: 'No records found.' }))
      );
    } else {
      for (const row of items) {
        const pkVal = row[res.primaryKey];
        const isDeleted = Boolean(res.deletedAtField && row[res.deletedAtField]);
        const applicableRowActions = isDeleted ? rowActions.filter((a) => a.allowDeleted) : rowActions;

        const tr = el(
          'tr',
          { className: isDeleted ? 'is-deleted' : '' },
          showCheckboxCol
            ? el(
                'td',
                {},
                !isDeleted || anyBulkAllowsDeleted
                  ? el('input', {
                      type: 'checkbox',
                      'aria-label': `Select ${pkVal}`,
                      checked: state.selectedIds.has(pkVal),
                      onChange: (e) => {
                        if (e.target.checked) state.selectedIds.add(pkVal);
                        else state.selectedIds.delete(pkVal);
                        updateResourceDataView();
                      },
                    })
                  : null
              )
            : null,
          ...visibleListCols.map((col) => {
            const val = row[col.name];
            const td = el('td');

            if (col.cellComponent) {
              td.textContent = formatDisplayValue(val, col);
              mountExtensionComponent(
                td,
                col.cellComponent,
                {
                  value: val,
                  record: row,
                  column: col,
                  resource: res,
                  api,
                },
                undefined,
                state.meta?.basePath || basePath
              ).catch(() => {});
              return td;
            }

            const relLabel = lookupRelationLabel(data.relationLabels, col.name, val);
            if (relLabel && typeof relLabel === 'object') {
              td.appendChild(
                el('button', {
                  type: 'button',
                  className: 'ra-relation-chip',
                  textContent: relLabel.label,
                  onClick: () => selectResource(relLabel.slug),
                })
              );
              return td;
            }

            if (col.kind === 'boolean') {
              td.appendChild(
                el('span', {
                  className: `ra-badge ${val ? 'ra-badge-success' : ''}`,
                  textContent: val ? 'True' : 'False',
                })
              );
              return td;
            }

            if (col.kind === 'enum' && val !== null && val !== undefined) {
              td.appendChild(el('span', { className: 'ra-badge ra-badge-primary', textContent: String(val) }));
              return td;
            }

            if (col.primary || col.kind === 'uuid') {
              td.className = 'ra-mono';
            }
            td.textContent = formatDisplayValue(val, col);
            return td;
          }),
          showActionCol
            ? el(
                'td',
                {},
                el(
                  'div',
                  { className: 'ra-row-actions' },
                  isDeleted ? el('span', { className: 'ra-badge ra-badge-danger', textContent: 'Deleted' }) : null,
                  !isDeleted && res.permissions.canEdit
                    ? el('button', {
                        type: 'button',
                        className: 'ra-btn ra-btn-sm',
                        textContent: 'Edit',
                        onClick: async () => {
                          clearPendingDrawerWork();
                          const seq = ++drawerRequestSeq;
                          const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
                          drawerAbortController = controller;
                          try {
                            const detail = await api.getOne(
                              res.slug,
                              pkVal,
                              false,
                              controller ? { signal: controller.signal } : {}
                            );
                            if (
                              disposed ||
                              !state.meta ||
                              state.activeType !== 'resource' ||
                              state.activeId !== res.slug ||
                              seq !== drawerRequestSeq
                            ) {
                              return;
                            }
                            state.drawer = { mode: 'edit', record: detail.data, relationLabels: detail.relationLabels || {} };
                            renderOverlays();
                          } catch (err) {
                            if (
                              disposed ||
                              !state.meta ||
                              state.activeType !== 'resource' ||
                              state.activeId !== res.slug ||
                              seq !== drawerRequestSeq ||
                              /** @type {any} */ (err)?.name === 'AbortError'
                            ) {
                              return;
                            }
                            addToast(err.message || 'Failed to load record', 'danger');
                          } finally {
                            if (drawerAbortController === controller) {
                              drawerAbortController = null;
                            }
                          }
                        },
                      })
                    : null,
                  !isDeleted && res.permissions.canDelete
                    ? el('button', {
                        type: 'button',
                        className: 'ra-btn ra-btn-sm ra-btn-danger',
                        textContent: 'Delete',
                        onClick: () => handleDelete(res, row),
                      })
                    : null,
                  isDeleted && res.softDelete && res.permissions.canRestore
                    ? el('button', {
                        type: 'button',
                        className: 'ra-btn ra-btn-sm ra-btn-success',
                        textContent: 'Restore',
                        onClick: () => handleRestore(res, row),
                      })
                    : null,
                  ...applicableRowActions.map((act) =>
                    el('button', {
                      type: 'button',
                      className: `ra-btn ra-btn-sm ${act.variant === 'danger' ? 'ra-btn-danger' : ''}`,
                      textContent: act.label,
                      onClick: () => handleAction(res, act, pkVal, isDeleted),
                    })
                  )
                )
              )
            : null
        );
        tbody.appendChild(tr);
      }
    }

    const effectiveTotalPages = Math.max(1, Number(data.totalPages) || 1);
    const safePage = Math.min(Math.max(1, Number(data.page) || 1), effectiveTotalPages);
    const startIdx = data.total === 0 || items.length === 0 ? 0 : Math.min(data.total, (safePage - 1) * data.pageSize + 1);
    const endIdx = data.total === 0 || items.length === 0 ? 0 : Math.min(data.total, startIdx + items.length - 1);

    const maxPageSize = Math.max(1, Number(state.meta?.maxPageSize) || 100);
    const defaultPageSize = Math.min(maxPageSize, Math.max(1, Number(state.meta?.defaultPageSize) || 25));
    const boundedStandardSizes = [10, 25, 50, 100, 200, 500].filter((size) => size <= maxPageSize);
    const pageSizeOptions = [
      ...new Set([
        ...boundedStandardSizes,
        defaultPageSize,
        Math.min(maxPageSize, Math.max(1, Number(state.pageSize) || defaultPageSize)),
        maxPageSize,
      ]),
    ]
      .filter((size) => Number.isSafeInteger(size) && size >= 1 && size <= maxPageSize)
      .sort((a, b) => a - b);

    const paginator = el(
      'div',
      { className: 'ra-paginator' },
      el('span', { textContent: `Showing ${startIdx}–${endIdx} of ${data.total}` }),
      el(
        'div',
        { className: 'ra-toolbar-group' },
        el(
          'select',
          {
            className: 'ra-select',
            'aria-label': 'Rows per page',
            onChange: (e) => {
              state.pageSize = Math.min(maxPageSize, Math.max(1, Number(e.target.value) || defaultPageSize));
              state.page = 1;
              loadList();
            },
          },
          ...pageSizeOptions.map((size) =>
            el('option', { value: String(size), textContent: `${size} / page`, selected: state.pageSize === size })
          )
        ),
        el('button', {
          type: 'button',
          className: 'ra-btn ra-btn-sm',
          textContent: 'Previous',
          disabled: safePage <= 1,
          onClick: () => {
            state.page = Math.max(1, safePage - 1);
            loadList();
          },
        }),
        el('span', { textContent: `Page ${safePage} / ${effectiveTotalPages}` }),
        el('button', {
          type: 'button',
          className: 'ra-btn ra-btn-sm',
          textContent: 'Next',
          disabled: safePage >= effectiveTotalPages,
          onClick: () => {
            state.page = Math.min(effectiveTotalPages, safePage + 1);
            loadList();
          },
        })
      )
    );

    return [
      bulkBar,
      el('div', { className: 'ra-table-wrap' }, el('table', { className: 'ra-table' }, el('thead', {}, theadRow), tbody)),
      paginator,
    ].filter(Boolean);
  }

  function renderResourceView(res) {
    if (!res.permissions?.canView) {
      mountedResourceSlug = null;
      resourceDataSlot = null;
      resourceSubtitleEl = null;
      return el('div', { className: 'ra-card ra-empty', textContent: 'You do not have permission to view this resource.' });
    }

    const data = state.listData || { items: [], total: 0, page: 1, pageSize: state.pageSize, totalPages: 1, relationLabels: {} };
    const colMap = new Map(res.columns.map((c) => [c.name, c]));
    const visibleListCols = res.listColumns.map((name) => colMap.get(name)).filter(Boolean);

    resourceSubtitleEl = el('p', {
      className: 'ra-header-subtitle',
      textContent: res.description || `${data.total} record${data.total === 1 ? '' : 's'} · table "${res.table}"`,
    });

    const header = el(
      'div',
      { className: 'ra-header' },
      el('div', {}, el('h1', { className: 'ra-header-title', textContent: res.label }), resourceSubtitleEl),
      el(
        'div',
        { className: 'ra-header-actions' },
        res.permissions.canCreate
          ? el('button', {
              type: 'button',
              className: 'ra-btn ra-btn-primary',
              textContent: `+ New ${res.singularLabel}`,
              onClick: () => {
                clearPendingDrawerWork();
                state.drawer = { mode: 'create', record: null };
                renderOverlays();
              },
            })
          : null,
        el('button', {
          type: 'button',
          className: 'ra-btn',
          textContent: 'Refresh',
          onClick: () => loadList(),
        })
      )
    );

    // Search + filter + trash toolbar (mounted stably so list refreshes never destroy input focus)
    const toolbarLeft = el('div', { className: 'ra-toolbar-group' });
    if (res.searchableFields.length > 0) {
      toolbarLeft.appendChild(
        el('input', {
          type: 'search',
          className: 'ra-input ra-search-input',
          placeholder: `Search ${res.searchableFields.join(', ')}…`,
          value: state.search,
          onInput: (e) => {
            state.search = e.target.value;
            state.page = 1;
            if (searchTimer) clearTimeout(searchTimer);
            searchTimer = setTimeout(() => {
              searchTimer = null;
              loadList();
            }, 250);
          },
        })
      );
    }

    // Enum & boolean quick filters
    for (const col of visibleListCols) {
      if (!col.filterable) continue;
      if (col.enumValues && col.enumValues.length > 0) {
        toolbarLeft.appendChild(
          el(
            'select',
            {
              className: 'ra-select',
              'aria-label': `Filter by ${col.label}`,
              onChange: (e) => {
                state.filters[col.name] = e.target.value;
                state.page = 1;
                loadList();
              },
            },
            el('option', { value: '', textContent: `All ${col.label}` }),
            ...col.enumValues.map((val) =>
              el('option', { value: String(val), textContent: String(val), selected: state.filters[col.name] === String(val) })
            )
          )
        );
      } else if (col.kind === 'boolean') {
        toolbarLeft.appendChild(
          el(
            'select',
            {
              className: 'ra-select',
              'aria-label': `Filter by ${col.label}`,
              onChange: (e) => {
                state.filters[col.name] = e.target.value;
                state.page = 1;
                loadList();
              },
            },
            el('option', { value: '', textContent: `All ${col.label}` }),
            el('option', { value: 'true', textContent: `${col.label}: Yes`, selected: state.filters[col.name] === 'true' }),
            el('option', { value: 'false', textContent: `${col.label}: No`, selected: state.filters[col.name] === 'false' })
          )
        );
      }
    }

    const toolbarRight = el('div', { className: 'ra-toolbar-group' });
    if (res.softDelete) {
      toolbarRight.appendChild(
        el(
          'label',
          { className: 'ra-toggle-label' },
          el('input', {
            type: 'checkbox',
            checked: state.withDeleted,
            onChange: (e) => {
              state.withDeleted = Boolean(e.target.checked);
              if (!state.withDeleted) state.onlyDeleted = false;
              state.page = 1;
              loadList();
            },
          }),
          el('span', { textContent: 'Show Deleted (Trash)' })
        )
      );
    }

    const toolbar = el('div', { className: 'ra-toolbar' }, toolbarLeft, toolbarRight);
    resourceDataSlot = el('div', { className: 'ra-resource-data' }, ...buildResourceDataNodes(res));
    mountedResourceSlug = res.slug;

    return el('div', { className: 'ra-main' }, header, el('div', { className: 'ra-card' }, toolbar, resourceDataSlot));
  }

  function renderCustomPageView(page) {
    const host = el('div', { className: 'ra-card ra-custom-page-host', textContent: `Loading ${page.label}…` });
    mountExtensionComponent(
      host,
      page.component,
      {
        page,
        meta: state.meta,
        api,
        basePath,
        navigateToResource: (slug) => selectResource(slug),
        notify: (msg, variant) => addToast(msg, variant),
      },
      undefined,
      state.meta?.basePath || basePath
    ).catch((err) => {
      host.replaceChildren(
        el('div', { className: 'ra-empty' }, el('p', { textContent: `Custom page component "${page.component}" could not be loaded in browser.` }), el('p', { className: 'ra-mono', textContent: err?.message || '' }))
      );
    });

    return el(
      'div',
      { className: 'ra-main' },
      el('div', { className: 'ra-header' }, el('div', {}, el('h1', { className: 'ra-header-title', textContent: page.label }), page.description ? el('p', { className: 'ra-header-subtitle', textContent: page.description }) : null)),
      host
    );
  }

  function render() {
    if (!state.meta) {
      if (state.authError) {
        renderAuthScreen();
        return;
      }
      rootEl.className = 'ra-boot';
      rootEl.replaceChildren(el('div', { className: 'ra-boot-spinner', textContent: `Loading ${config.title || 'Nulweld Admin'}…` }));
      return;
    }

    const viewableResources = (state.meta.resources || []).filter((r) => r.permissions?.canView);
    const pages = state.meta.pages || [];

    const userLabel = state.meta.user
      ? state.meta.user.email || state.meta.user.name || state.meta.user.username || state.meta.user.id || 'Signed In'
      : null;

    themeToggleBtn = el('button', {
      type: 'button',
      className: 'ra-btn ra-btn-sm',
      textContent: state.theme === 'dark' ? 'Light Mode' : 'Dark Mode',
      onClick: () => {
        state.theme = state.theme === 'dark' ? 'light' : 'dark';
        applyTheme();
        if (themeToggleBtn) {
          themeToggleBtn.textContent = state.theme === 'dark' ? 'Light Mode' : 'Dark Mode';
        }
      },
    });

    const topbar = el(
      'header',
      { className: 'ra-topbar' },
      el('div', { className: 'ra-brand' }, el('span', { className: 'ra-brand-badge' }, createNulweldLogoSvg(26)), el('span', { textContent: state.meta.title || config.title || 'Nulweld Admin' })),
      el(
        'div',
        { className: 'ra-topbar-actions' },
        userLabel ? el('span', { className: 'ra-user-pill', textContent: String(userLabel) }) : null,
        themeToggleBtn,
        safeSessionGet(TOKEN_STORAGE_KEY)
          ? el('button', {
              type: 'button',
              className: 'ra-btn ra-btn-sm ra-btn-ghost',
              textContent: 'Sign Out',
              onClick: () => {
                safeSessionRemove(TOKEN_STORAGE_KEY);
                resetUserState('Signed out.');
                render();
              },
            })
          : null
      )
    );

    const sidebar = el(
      'aside',
      { className: 'ra-sidebar' },
      pages.length > 0
        ? el(
            'nav',
            { 'aria-label': 'Custom Pages' },
            el('div', { className: 'ra-nav-section-title', textContent: 'Pages' }),
            el(
              'div',
              { className: 'ra-nav-list' },
              ...pages.map((p) =>
                el(
                  'button',
                  {
                    type: 'button',
                    className: `ra-nav-item ${state.activeType === 'page' && state.activeId === p.id ? 'is-active' : ''}`.trim(),
                    onClick: () => selectPage(p.id),
                  },
                  el('span', { className: 'ra-nav-item-label', textContent: p.label })
                )
              )
            )
          )
        : null,
      el(
        'nav',
        { 'aria-label': 'Database Resources' },
        el('div', { className: 'ra-nav-section-title', textContent: 'Resources' }),
        el(
          'div',
          { className: 'ra-nav-list' },
          viewableResources.length === 0
            ? el('div', { className: 'ra-field-hint', textContent: 'No accessible resources' })
            : viewableResources.map((r) =>
                el(
                  'button',
                  {
                    type: 'button',
                    className: `ra-nav-item ${state.activeType === 'resource' && state.activeId === r.slug ? 'is-active' : ''}`.trim(),
                    onClick: () => selectResource(r.slug),
                  },
                  el('span', { className: 'ra-nav-item-label', textContent: r.label })
                )
              )
        )
      )
    );

    let mainContent;
    if (state.activeType === 'page') {
      const page = getActivePage();
      mainContent = page ? renderCustomPageView(page) : el('div', { className: 'ra-main' }, el('div', { className: 'ra-card ra-empty', textContent: 'Page not found.' }));
    } else if (state.activeType === 'resource') {
      const res = getActiveResource();
      mainContent = res ? renderResourceView(res) : el('div', { className: 'ra-main' }, el('div', { className: 'ra-card ra-empty', textContent: 'Select a resource from the sidebar.' }));
    } else {
      mainContent = el('div', { className: 'ra-main' }, el('div', { className: 'ra-card ra-empty', textContent: 'Select a resource or page from the sidebar.' }));
    }

    rootEl.className = '';
    rootEl.replaceChildren(el('div', { className: 'ra-shell' }, topbar, sidebar, mainContent), overlayHost, toastHost);
    renderToasts();
  }

  function onKeyDown(e) {
    if (e.key === 'Escape') {
      if (state.confirmModal) {
        state.confirmModal = null;
        renderOverlays();
      } else if (state.drawer) {
        closeDrawer();
      }
    }
  }
  document.addEventListener('keydown', onKeyDown);

  loadMeta();

  return {
    api,
    state,
    reload: loadMeta,
    loadList,
    selectResource,
    selectPage,
    destroy() {
      disposed = true;
      clearPendingListWork();
      clearAllToastTimers();
      document.removeEventListener('keydown', onKeyDown);
    },
  };
}

// Auto-boot when running inside the Admin SPA HTML document
if (typeof document !== 'undefined') {
  const rootEl = document.getElementById('nulweld-admin-root');
  const cfgEl = document.getElementById('nulweld-admin-config');
  if (rootEl && cfgEl) {
    let parsedCfg = { title: 'Nulweld Admin', basePath: '/admin' };
    try {
      parsedCfg = JSON.parse(cfgEl.textContent || '{}');
    } catch {
      // keep defaults
    }
    const instance = mountAdminApp(rootEl, parsedCfg);
    /** @type {any} */ (window).__RESOLVE_ADMIN__ = instance;
  }
}
