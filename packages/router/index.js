// @ts-check
import { signal, effect, h, createToken, inject, HEAD_TOKEN, VERSION } from '../core/index.js';

export const ROUTER_TOKEN = createToken('@nulweld/router');

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/g;
const DANGEROUS_SCHEME_RE = /^(?:javascript|vbscript|data):/i;
const PERCENT_RUN_RE = /(?:%[0-9A-Fa-f]{2})+/g;

/**
 * Resolve `.` and `..` dot-segments using a root-clamped segment stack.
 * @param {string} rawPath
 * @returns {string}
 */
function normalizePathSegments(rawPath) {
  const cleaned = String(rawPath || '/').replace(/\\/g, '/');
  const rawSegments = cleaned.split('/');
  /** @type {string[]} */
  const stack = [];
  for (let i = 0; i < rawSegments.length; i++) {
    const seg = rawSegments[i];
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      if (stack.length > 0) stack.pop();
      continue;
    }
    stack.push(seg);
  }
  return '/' + stack.join('/');
}

/**
 * Normalize base path: '' or '/sub' (leading slash, no trailing slash, no open-redirect `//`, `\`, or control chars).
 * @param {string} base
 * @returns {string}
 */
function normalizeBase(base) {
  if (!base || base === '/') return '';
  const stripped = String(base).replace(CONTROL_CHARS_RE, '').trim();
  if (!stripped || stripped === '/') return '';
  const normalized = normalizePathSegments(stripped);
  return normalized === '/' ? '' : normalized;
}

/**
 * Normalize a route path segment pair into a canonical pattern starting with '/'.
 * @param {string} parent
 * @param {string} child
 * @returns {string}
 */
function joinPaths(parent, child) {
  const p = String(parent || '').replace(/\/+$/, '');
  const c = String(child || '').replace(/^\/+|\/+$/g, '');
  if (!p && !c) return '/';
  if (!c) return p.startsWith('/') ? p : '/' + p;
  if (!p) return '/' + c;
  return (p.startsWith('/') ? p : '/' + p) + '/' + c;
}

/**
 * @param {string} str
 * @returns {string[]}
 */
function splitSegments(str) {
  const clean = String(str || '').replace(/^\/+|\/+$/g, '');
  return clean ? clean.split('/') : [];
}

/**
 * Decode a single URL path segment without crashing on malformed `%` sequences.
 * When a segment contains a literal `%` alongside valid percent-encoded bytes
 * (e.g. `2%%200%20g`), decodes valid UTF-8 percent-encoded runs while preserving
 * stray or malformed `%` sequences intact.
 * @param {string} seg
 * @returns {string}
 */
function decodeSegment(seg) {
  if (!seg.includes('%')) return seg;
  try {
    return decodeURIComponent(seg);
  } catch {
    return seg.replace(PERCENT_RUN_RE, (run) => {
      try {
        return decodeURIComponent(run);
      } catch {
        return run;
      }
    });
  }
}

/**
 * Parse a query string (without leading '?') into a safe object without prototype pollution.
 * @param {string} search
 * @returns {Record<string, string | string[]>}
 */
function parseQuery(search) {
  /** @type {Record<string, string | string[]>} */
  const acc = Object.create(null);
  if (!search) return {};
  const sp = new URLSearchParams(search);
  for (const [k, v] of sp.entries()) {
    if (FORBIDDEN_KEYS.has(k)) continue;
    if (k in acc) {
      const existing = acc[k];
      if (Array.isArray(existing)) {
        existing.push(v);
      } else {
        acc[k] = [existing, v];
      }
    } else {
      acc[k] = v;
    }
  }
  return { ...acc };
}

/**
 * Parse a raw location string into normalized path, search, query, hash, fullPath.
 * Normalizes backslashes, collapses repeated leading slashes (preventing `//evil.com`
 * open redirects and `///` empty-path collapse), and guarantees a canonical leading `/`.
 * @param {string} input
 * @param {string} base
 */
function parseLocation(input, base) {
  let raw = String(input ?? '/').replace(CONTROL_CHARS_RE, '').trimStart();
  // Block executable/dangerous schemes even when obfuscated with whitespace/control chars
  if (DANGEROUS_SCHEME_RE.test(raw.replace(/\s+/g, ''))) {
    raw = '/';
  }
  // Strip origin if a full http(s) URL is passed
  if (/^https?:\/\//i.test(raw)) {
    try {
      const u = new URL(raw);
      raw = u.pathname + u.search + u.hash;
    } catch {
      // fall through
    }
  }
  let hash = '';
  const hashIdx = raw.indexOf('#');
  if (hashIdx !== -1) {
    hash = raw.slice(hashIdx);
    raw = raw.slice(0, hashIdx);
  }
  let search = '';
  const qIdx = raw.indexOf('?');
  if (qIdx !== -1) {
    search = raw.slice(qIdx + 1);
    raw = raw.slice(0, qIdx);
  }
  let path = normalizePathSegments(raw || '/');
  if (base && (path === base || path.startsWith(base + '/'))) {
    path = normalizePathSegments(path.slice(base.length) || '/');
  }
  const query = parseQuery(search);
  const fullPath = path + (search ? '?' + search : '') + hash;
  return { path, search, query, hash, fullPath };
}

/**
 * Compute specificity score so static > :param > * wildcard, preserving order on ties.
 * @param {string[]} segs
 * @returns {number}
 */
function scoreSegments(segs) {
  let hasWildcard = false;
  let score = 0;
  for (const seg of segs) {
    if (seg === '*' || seg === '(.*)' || seg.startsWith('*') || (seg.startsWith(':') && seg.endsWith('*'))) {
      hasWildcard = true;
      break;
    }
    score += seg.startsWith(':') ? 10 : 100;
  }
  return hasWildcard ? score : 100000 + score;
}

/**
 * Compile nested route definitions into a flat, specificity-ranked matcher table.
 * @param {any[]} routes
 * @param {string} parentPath
 * @param {any[]} parentChain
 * @param {any[]} out
 */
function compileRoutes(routes, parentPath = '', parentChain = [], out = []) {
  for (const route of routes || []) {
    const fullPattern = joinPaths(parentPath, route.path ?? '');
    const chain = [...parentChain, route];
    const hasChildren = Array.isArray(route.children) && route.children.length > 0;

    if (hasChildren) {
      compileRoutes(route.children, fullPattern, chain, out);
      const hasIndexChild = route.children.some((c) => !c.path || c.path === '' || c.path === '/');
      if (!hasIndexChild && (route.component || route.load)) {
        const segments = splitSegments(fullPattern);
        out.push({ pattern: fullPattern, segments, score: scoreSegments(segments), matched: chain });
      }
    } else {
      const segments = splitSegments(fullPattern);
      out.push({ pattern: fullPattern, segments, score: scoreSegments(segments), matched: chain });
    }
  }
  return out;
}

/**
 * Compare a static pattern segment with a path segment after percent-decoding both, so a route
 * declared as `/über` or `/my page` still matches the encoded `location.pathname` the browser
 * reports on a direct load, reload or popstate. A decoded `/` never matches: it is not one segment.
 * @param {string} patternSeg
 * @param {string} pathSeg
 * @returns {boolean}
 */
function staticSegmentEquals(patternSeg, pathSeg) {
  if (!pathSeg.includes('%') && !patternSeg.includes('%')) return false;
  const decodedPath = decodeSegment(pathSeg);
  if (decodedPath.includes('/')) return false;
  return decodedPath === decodeSegment(patternSeg);
}

/**
 * Match compiled pattern segments against concrete path segments.
 * @param {string[]} patternSegs
 * @param {string[]} pathSegs
 * @returns {Record<string, string> | null}
 */
function matchSegments(patternSegs, pathSegs) {
  /** @type {Record<string, string>} */
  const params = Object.create(null);
  for (let i = 0; i < patternSegs.length; i++) {
    const seg = patternSegs[i];
    if (seg === '*' || seg === '(.*)' || seg.startsWith('*')) {
      const key = seg.startsWith('*') && seg.length > 1 ? seg.slice(1) : '*';
      if (!FORBIDDEN_KEYS.has(key)) {
        params[key] = pathSegs.slice(i).map(decodeSegment).join('/');
      }
      return { ...params };
    }
    if (seg.startsWith(':') && seg.endsWith('*')) {
      const cleanName = seg.slice(1, -1);
      if (cleanName && !FORBIDDEN_KEYS.has(cleanName)) {
        params[cleanName] = pathSegs.slice(i).map(decodeSegment).join('/');
      }
      return { ...params };
    }
    if (i >= pathSegs.length) return null;
    if (seg.startsWith(':')) {
      const name = seg.slice(1);
      if (!FORBIDDEN_KEYS.has(name)) {
        params[name] = decodeSegment(pathSegs[i]);
      }
    } else if (seg !== pathSegs[i] && !staticSegmentEquals(seg, pathSegs[i])) {
      return null;
    }
  }
  return patternSegs.length === pathSegs.length ? { ...params } : null;
}

/**
 * @param {any} val
 * @returns {boolean}
 */
function isThenable(val) {
  return val !== null && (typeof val === 'object' || typeof val === 'function') && typeof val.then === 'function';
}

/**
 * @param {any} mod
 * @returns {Function | null}
 */
function unwrapComponent(mod) {
  if (!mod) return null;
  if (typeof mod === 'function') return mod;
  if (typeof mod === 'object' && typeof mod.default === 'function') return mod.default;
  return null;
}

function hasBrowserWindow() {
  return typeof window !== 'undefined' && typeof window.location !== 'undefined';
}

function hasBrowserHistory() {
  return hasBrowserWindow() && typeof window.history !== 'undefined' && typeof window.history.pushState === 'function';
}

/**
 * Create a reactive, SSR-safe client/server router plugin for Nulweld.
 * @param {{
 *   routes: any[],
 *   base?: string,
 *   mode?: 'history' | 'hash' | 'memory',
 *   fallback?: Function | null,
 *   fallbackHead?: any,
 *   initialPath?: string,
 *   viewTransitions?: boolean,
 * }} options
 */
export function createRouter({
  routes = [],
  base = '',
  mode = 'history',
  fallback = null,
  fallbackHead = null,
  initialPath,
  viewTransitions = false,
} = {}) {
  const normalizedBase = normalizeBase(base);
  const compiled = compileRoutes(routes).sort((a, b) => b.score - a.score);
  const lazyCache = new WeakMap();
  const prefetchCache = new WeakMap();

  let navId = 0;
  let navAttemptId = 0;
  /** @type {AbortController | null} */
  let activeAbort = null;
  /** @type {Promise<any>} */
  let pendingNav = Promise.resolve();
  /** @type {string | null} */
  let lastProgrammaticHash = null;
  let pendingHashEchoes = 0;
  /** @type {any} */
  let lastSyncedHead = null;
  /** @type {any} */
  let lastSyncedState = null;
  /** @type {(() => any) | null} */
  let resolveInstalledHead = null;

  // In-memory history stack (used in memory mode / SSR / Node tests)
  /** @type {string[]} */
  const memoryStack = [];
  let memoryIndex = -1;

  /**
   * Format browser-facing href from a normalized fullPath.
   * @param {string} fullPath
   */
  function toHref(fullPath) {
    if (mode === 'hash') {
      return '#' + fullPath;
    }
    return normalizedBase ? normalizedBase + (fullPath === '/' ? '' : fullPath) || normalizedBase : fullPath;
  }

  /**
   * Synchronously resolve a path against the route table.
   * @param {string} input
   */
  function resolve(input) {
    const loc = parseLocation(input, normalizedBase);
    const pathSegs = splitSegments(loc.path);

    for (const entry of compiled) {
      const params = matchSegments(entry.segments, pathSegs);
      if (params !== null) {
        /** @type {Record<string, any>} */
        const meta = {};
        for (const rec of entry.matched) {
          if (rec.meta && typeof rec.meta === 'object') {
            Object.assign(meta, rec.meta);
          }
        }
        const leaf = entry.matched[entry.matched.length - 1] || null;
        return {
          path: loc.path,
          fullPath: loc.fullPath,
          href: toHref(loc.fullPath),
          params,
          query: loc.query,
          hash: loc.hash,
          meta,
          matched: entry.matched,
          route: leaf,
          status: 200,
        };
      }
    }

    return {
      path: loc.path,
      fullPath: loc.fullPath,
      href: toHref(loc.fullPath),
      params: {},
      query: loc.query,
      hash: loc.hash,
      meta: {},
      matched: [],
      route: null,
      status: 404,
    };
  }

  /**
   * Extract currently available (sync or cached) component & layouts for a resolved match.
   * @param {ReturnType<typeof resolve>} resolved
   */
  function getSyncRenderables(resolved) {
    /** @type {Function[]} */
    const layouts = [];
    for (const rec of resolved.matched) {
      if (typeof rec.layout === 'function') {
        layouts.push(rec.layout);
      }
    }
    const leaf = resolved.route;
    let component = null;
    if (leaf) {
      if (typeof leaf.component === 'function') {
        component = leaf.component;
      } else if (lazyCache.has(leaf)) {
        component = lazyCache.get(leaf);
      }
    }
    return { component, layouts };
  }

  /**
   * Build a RouteState snapshot.
   * @param {ReturnType<typeof resolve>} resolved
   * @param {{ component?: Function | null, layouts?: Function[], data?: any, loading?: boolean, error?: any }} extra
   */
  function buildState(resolved, extra = {}) {
    return {
      path: resolved.path,
      fullPath: resolved.fullPath,
      href: resolved.href,
      params: resolved.params,
      query: resolved.query,
      hash: resolved.hash,
      meta: resolved.meta,
      matched: resolved.matched,
      route: resolved.route,
      status: resolved.status,
      component: extra.component ?? null,
      layouts: extra.layouts ?? [],
      data: extra.data,
      loading: Boolean(extra.loading),
      error: extra.error ?? null,
    };
  }

  function readInitialPath() {
    if (initialPath !== undefined && initialPath !== null) {
      return String(initialPath);
    }
    if (hasBrowserWindow()) {
      if (mode === 'hash') {
        return (window.location.hash || '#/').replace(/^#/, '') || '/';
      }
      if (mode === 'history') {
        return window.location.pathname + window.location.search + window.location.hash;
      }
    }
    return '/';
  }

  const startPath = readInitialPath();
  const initialResolved = resolve(startPath);
  const initialRenderables = getSyncRenderables(initialResolved);
  const initialNeedsPipeline =
    initialResolved.matched.some((r) => typeof r.beforeEnter === 'function' || typeof r.loader === 'function') ||
    Boolean(initialResolved.route && !initialRenderables.component && typeof initialResolved.route.load === 'function');

  const current = signal(
    buildState(initialResolved, {
      component: initialNeedsPipeline ? null : initialRenderables.component,
      layouts: initialNeedsPipeline ? [] : initialRenderables.layouts,
      loading: initialNeedsPipeline,
      error: null,
    })
  );
  pendingNav = Promise.resolve(current.peek());

  memoryStack.push(initialResolved.fullPath);
  memoryIndex = 0;

  /**
   * Record location in browser history or memory stack.
   * @param {ReturnType<typeof resolve>} resolved
   * @param {boolean} replace
   * @param {boolean} fromPopstate
   */
  function commitHistory(resolved, replace, fromPopstate) {
    if (!fromPopstate) {
      if (replace) {
        if (memoryIndex >= 0) {
          memoryStack[memoryIndex] = resolved.fullPath;
        } else {
          memoryStack.push(resolved.fullPath);
          memoryIndex = 0;
        }
      } else {
        memoryStack.splice(memoryIndex + 1);
        memoryStack.push(resolved.fullPath);
        memoryIndex = memoryStack.length - 1;
      }

      if (mode === 'history' && hasBrowserHistory()) {
        const url = toHref(resolved.fullPath);
        try {
          if (replace) {
            window.history.replaceState({ path: resolved.fullPath }, '', url);
          } else {
            window.history.pushState({ path: resolved.fullPath }, '', url);
          }
        } catch {
          // Ignore SecurityError or restricted History API failures
        }
      } else if (mode === 'hash' && hasBrowserWindow()) {
        const targetHash = '#' + resolved.fullPath;
        if (replace && hasBrowserHistory()) {
          pendingHashEchoes = 0;
          lastProgrammaticHash = null;
          try {
            window.history.replaceState({ path: resolved.fullPath }, '', targetHash);
          } catch {
            // Ignore SecurityError or restricted History API failures
          }
        } else if (window.location.hash !== targetHash) {
          lastProgrammaticHash = targetHash;
          pendingHashEchoes = 1;
          window.location.hash = targetHash;
        }
      }
    }
  }

  /**
   * Update `current` route signal, optionally using the View Transitions API on client navigations.
   * Returns a Promise settling after `transition.updateCallbackDone` when animating, or the committed state synchronously.
   * @param {any} nextState
   * @param {number} myNavId
   * @param {boolean} [animate]
   * @returns {any}
   */
  function commitCurrentState(nextState, myNavId, animate = false) {
    if (myNavId !== navId) {
      return current.peek();
    }
    if (
      animate &&
      viewTransitions &&
      mode !== 'memory' &&
      hasBrowserWindow() &&
      typeof document !== 'undefined' &&
      typeof document.startViewTransition === 'function'
    ) {
      const reduced =
        typeof window.matchMedia === 'function' &&
        window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      if (!reduced) {
        try {
          let applied = false;
          const transition = document.startViewTransition(() => {
            if (myNavId !== navId) return;
            applied = true;
            current.value = nextState;
          });
          if (transition && typeof transition === 'object') {
            if (transition.ready && typeof transition.ready.catch === 'function') {
              transition.ready.catch(() => {});
            }
            if (transition.finished && typeof transition.finished.catch === 'function') {
              transition.finished.catch(() => {});
            }
            if (transition.updateCallbackDone && typeof transition.updateCallbackDone.then === 'function') {
              return transition.updateCallbackDone.then(
                () => {
                  if (!applied && myNavId === navId) {
                    applied = true;
                    current.value = nextState;
                  }
                  return current.peek();
                },
                () => {
                  if (!applied && myNavId === navId) {
                    applied = true;
                    current.value = nextState;
                  }
                  return current.peek();
                },
              );
            }
          }
          if (!applied && myNavId === navId) {
            applied = true;
            current.value = nextState;
          }
          return current.peek();
        } catch {
          // Fall back cleanly if View Transition is aborted or unsupported
        }
      }
    }
    if (myNavId === navId) {
      current.value = nextState;
    }
    return current.peek();
  }

  /**
   * Check whether the active route head resolver for `state` is a function (which may read reactive signals/i18n).
   * @param {any} state
   * @returns {boolean}
   */
  function hasDynamicRouteHead(state) {
    if (!state) return false;
    if (state.status === 404 && fallbackHead) {
      return typeof fallbackHead === 'function';
    }
    if (Array.isArray(state.matched) && state.matched.length > 0) {
      for (let i = state.matched.length - 1; i >= 0; i--) {
        const rec = state.matched[i];
        if (rec && rec.head !== undefined && rec.head !== null) {
          return typeof rec.head === 'function';
        }
      }
    }
    return false;
  }

  /**
   * Resolve and apply `route.head` (or `fallbackHead`) onto an installed `@nulweld/web` `HEAD_TOKEN`.
   * Skips transient loading states so dynamic `route.head(r)` resolvers always see settled `r.data`.
   * @param {any} headPlugin
   * @param {any} state
   * @param {{ preservePage?: boolean }} [options]
   */
  function syncRouteHead(headPlugin, state, options) {
    if (!headPlugin || typeof headPlugin.setRoute !== 'function' || !state || state.loading === true) {
      return;
    }
    lastSyncedHead = headPlugin;
    lastSyncedState = state;
    let resolvedHead = null;
    if (state.status === 404 && fallbackHead) {
      if (typeof fallbackHead === 'function') {
        try {
          resolvedHead = fallbackHead(state);
        } catch {
          resolvedHead = null;
        }
      } else {
        resolvedHead = fallbackHead;
      }
    } else if (Array.isArray(state.matched) && state.matched.length > 0) {
      // Deepest matched route with a `head` descriptor wins
      for (let i = state.matched.length - 1; i >= 0; i--) {
        const rec = state.matched[i];
        if (rec && rec.head !== undefined && rec.head !== null) {
          if (typeof rec.head === 'function') {
            try {
              resolvedHead = rec.head(state);
            } catch {
              resolvedHead = null;
            }
          } else {
            resolvedHead = rec.head;
          }
          break;
        }
      }
    }
    if (options && options.preservePage) {
      headPlugin.setRoute(resolvedHead || null, { preservePage: true });
    } else {
      headPlugin.setRoute(resolvedHead || null);
    }
  }

  /**
   * Sync route head only if `(headPlugin, state)` has not already been synced
   * (or whenever `forceDynamic` is set and the active route has a dynamic function head).
   * @param {any} headPlugin
   * @param {any} state
   * @param {boolean} [forceDynamic=false]
   */
  function syncRouteHeadIfNeeded(headPlugin, state, forceDynamic = false) {
    if (!headPlugin || !state || state.loading === true) return;
    if (headPlugin === lastSyncedHead && state === lastSyncedState) {
      if (forceDynamic && hasDynamicRouteHead(state)) {
        syncRouteHead(headPlugin, state);
      }
      return;
    }
    syncRouteHead(headPlugin, state);
  }

  /**
   * Start or reuse an in-flight lazy route loader promise so concurrent `prefetch()`
   * and `finalizeAsync()` share a single `leaf.load()` invocation.
   * @param {any} leaf
   * @returns {{ raw: Promise<any>, safe: Promise<void> }}
   */
  function startLazyLoad(leaf) {
    const inflight = prefetchCache.get(leaf);
    if (inflight) return inflight;

    const raw = Promise.resolve().then(() => leaf.load());
    /** @type {{ raw: Promise<any>, safe: Promise<void> }} */
    const entry = {
      raw,
      safe: Promise.resolve(),
    };
    entry.safe = raw
      .then((mod) => {
        const comp = unwrapComponent(mod);
        if (comp) {
          lazyCache.set(leaf, comp);
        }
      })
      .catch(() => {
        // Prefetch failures are non-fatal; actual navigation surfaces errors via `entry.raw`
      })
      .finally(() => {
        if (prefetchCache.get(leaf) === entry) {
          prefetchCache.delete(leaf);
        }
      });
    prefetchCache.set(leaf, entry);
    return entry;
  }

  /**
   * Prefetch a lazy route's `load()` module so navigation feels instantaneous.
   * Safe no-op for non-lazy routes, unknown routes, or repeated calls.
   * @param {string} input
   * @returns {Promise<void>}
   */
  function prefetch(input) {
    if (!input || typeof input !== 'string') return Promise.resolve();
    const resolved = resolve(input);
    const leaf = resolved.route;
    if (!leaf || typeof leaf.component === 'function' || typeof leaf.load !== 'function') {
      return Promise.resolve();
    }
    if (lazyCache.has(leaf)) return Promise.resolve();
    return startLazyLoad(leaf).safe;
  }

  /**
   * Execute lazy loaders and data loaders for a resolved match.
   * @param {ReturnType<typeof resolve>} resolved
   * @param {number} myNavId
   * @param {boolean} [isInitial]
   */
  async function finalizeAsync(resolved, myNavId, isInitial = false) {
    const sync = getSyncRenderables(resolved);
    const leaf = resolved.route;
    const needsLazy = Boolean(leaf && !sync.component && typeof leaf.load === 'function');
    const loaders = resolved.matched.filter((r) => typeof r.loader === 'function');

    if (!needsLazy && loaders.length === 0) {
      const nextState = buildState(resolved, {
        component: sync.component,
        layouts: sync.layouts,
        data: undefined,
        loading: false,
        error: null,
      });
      current.value = nextState;
      return nextState;
    }

    // Emit loading state immediately
    current.value = buildState(resolved, {
      component: sync.component,
      layouts: sync.layouts,
      data: undefined,
      loading: true,
      error: null,
    });

    if (activeAbort) {
      activeAbort.abort();
    }
    const controller = new AbortController();
    activeAbort = controller;

    let component = sync.component;
    let data = undefined;

    try {
      const tasks = [];

      if (needsLazy && leaf) {
        const entry = startLazyLoad(leaf);
        tasks.push(
          entry.raw.then((mod) => {
            const comp = unwrapComponent(mod);
            if (!comp) {
              throw new Error(`Lazy route "${resolved.path}" did not export a valid component function.`);
            }
            lazyCache.set(leaf, comp);
            component = comp;
          })
        );
      }

      if (loaders.length > 0) {
        const ctx = {
          path: resolved.path,
          fullPath: resolved.fullPath,
          params: resolved.params,
          query: resolved.query,
          hash: resolved.hash,
          meta: resolved.meta,
          signal: controller.signal,
          router,
        };
        tasks.push(
          Promise.all(
            loaders.map((r) => {
              try {
                return Promise.resolve(r.loader(ctx));
              } catch (syncErr) {
                return Promise.reject(syncErr);
              }
            })
          ).then((results) => {
            if (results.length === 1) {
              data = results[0];
            } else {
              const allPlain = results.every(
                (r) =>
                  r === undefined ||
                  (r !== null &&
                    typeof r === 'object' &&
                    !Array.isArray(r) &&
                    (Object.getPrototypeOf(r) === Object.prototype || Object.getPrototypeOf(r) === null)),
              );
              if (allPlain) {
                const merged = {};
                for (let i = 0; i < results.length; i++) {
                  if (results[i] !== undefined) {
                    Object.assign(merged, results[i]);
                  }
                }
                data = merged;
              } else {
                data = results[results.length - 1];
              }
            }
          })
        );
      }

      await Promise.all(tasks);

      if (myNavId !== navId) return current.peek();

      const doneState = buildState(resolved, {
        component,
        layouts: sync.layouts,
        data,
        loading: false,
        error: null,
      });
      return await commitCurrentState(doneState, myNavId, !isInitial);
    } catch (err) {
      if (myNavId !== navId) return current.peek();
      if (!controller.signal.aborted) {
        controller.abort();
      }

      const errState = buildState(resolved, {
        component,
        layouts: sync.layouts,
        data: undefined,
        loading: false,
        error: err,
      });
      current.value = errState;
      return errState;
    } finally {
      if (activeAbort === controller) {
        activeAbort = null;
      }
    }
  }

  /**
   * Core navigation pipeline: resolve -> guards -> history -> lazy load & loader -> state update.
   * Runs synchronously when there are no async guards, lazy loads, or data loaders.
   * @param {string} targetPath
   * @param {{ replace?: boolean, fromPopstate?: boolean, redirectDepth?: number, isInitial?: boolean, targetMemoryIndex?: number, _rootPendingNav?: Promise<any> }} [opts]
   */
  function navigate(targetPath, opts = {}) {
    const {
      replace = false,
      fromPopstate = false,
      redirectDepth = 0,
      isInitial = false,
      targetMemoryIndex = -1,
      _rootPendingNav = undefined,
    } = opts;

    const from = isInitial ? null : current.peek();
    const initialPendingNav = _rootPendingNav !== undefined ? _rootPendingNav : pendingNav;

    if (redirectDepth > 10) {
      if (activeAbort) {
        activeAbort.abort();
        activeAbort = null;
      }
      ++navAttemptId;
      ++navId;
      const err = new Error(`Router redirect loop detected while navigating to "${targetPath}".`);
      const prev = from ?? current.peek();
      current.value = {
        ...prev,
        component: from ? prev.component : null,
        layouts: from ? prev.layouts : [],
        loading: false,
        error: err,
      };
      pendingNav = Promise.resolve(current.peek());
      return pendingNav;
    }

    const myAttemptId = ++navAttemptId;

    const resolved = resolve(targetPath);
    const guards = resolved.matched.filter((r) => typeof r.beforeEnter === 'function');

    const handleCancel = () => {
      if (from === null) {
        const deniedState = buildState(resolved, {
          component: null,
          layouts: [],
          loading: false,
          error: null,
        });
        current.value = deniedState;
        return deniedState;
      }
      if (fromPopstate && targetMemoryIndex === -1) {
        // Restore browser URL when a popstate/hashchange navigation is cancelled by a guard
        if (mode === 'history' && hasBrowserHistory()) {
          try {
            window.history.pushState({ path: from.fullPath }, '', toHref(from.fullPath));
          } catch {
            // Ignore SecurityError or restricted History API failures
          }
        } else if (mode === 'hash' && hasBrowserWindow()) {
          const restoreHash = '#' + from.fullPath;
          if (hasBrowserHistory()) {
            pendingHashEchoes = 0;
            lastProgrammaticHash = null;
            try {
              window.history.pushState({ path: from.fullPath }, '', restoreHash);
            } catch {
              // Ignore SecurityError or restricted History API failures
            }
          } else if (window.location.hash !== restoreHash) {
            lastProgrammaticHash = restoreHash;
            pendingHashEchoes = 1;
            window.location.hash = restoreHash;
          }
        }
      }
      return current.peek();
    };

    const handleGuardError = (err) => {
      if (activeAbort) {
        activeAbort.abort();
        activeAbort = null;
      }
      ++navId;
      const baseState = from ?? buildState(resolved, { component: null, layouts: [] });
      current.value = {
        ...baseState,
        component: from ? baseState.component : null,
        layouts: from ? baseState.layouts : [],
        loading: false,
        error: err,
      };
      return current.peek();
    };

    const finishAfterGuards = () => {
      if (myAttemptId !== navAttemptId) return Promise.resolve(current.peek());
      const myNavId = ++navId;
      if (activeAbort) {
        activeAbort.abort();
        activeAbort = null;
      }
      if (targetMemoryIndex >= 0) {
        memoryIndex = targetMemoryIndex;
      }
      commitHistory(resolved, replace, fromPopstate);

      const sync = getSyncRenderables(resolved);
      const leaf = resolved.route;
      const needsLazy = Boolean(leaf && !sync.component && typeof leaf.load === 'function');
      const hasLoader = resolved.matched.some((r) => typeof r.loader === 'function');

      if (!needsLazy && !hasLoader) {
        const nextState = buildState(resolved, {
          component: sync.component,
          layouts: sync.layouts,
          data: undefined,
          loading: false,
          error: null,
        });
        const committed = commitCurrentState(
          nextState,
          myNavId,
          !isInitial && from !== null && from.path !== resolved.path,
        );
        return isThenable(committed) ? committed : Promise.resolve(committed);
      }

      return finalizeAsync(resolved, myNavId, isInitial);
    };

    if (guards.length === 0) {
      pendingNav = finishAfterGuards();
      return pendingNav;
    }

    // Run guards sequentially (staying synchronous if every guard returns synchronously)
    let wasCancelled = false;
    let isAsyncGuard = false;
    const runGuardsFrom = (index) => {
      for (let i = index; i < guards.length; i++) {
        let res;
        try {
          res = guards[i].beforeEnter(resolved, from);
        } catch (err) {
          if (myAttemptId !== navAttemptId) return Promise.resolve(current.peek());
          return Promise.resolve(handleGuardError(err));
        }

        if (myAttemptId !== navAttemptId) {
          return Promise.resolve(current.peek());
        }

        if (isThenable(res)) {
          isAsyncGuard = true;
          return Promise.resolve(res).then(
            (asyncRes) => {
              if (myAttemptId !== navAttemptId) return current.peek();
              if (asyncRes === false) {
                wasCancelled = true;
                return handleCancel();
              }
              if (typeof asyncRes === 'string') {
                return navigate(asyncRes, {
                  replace: replace || fromPopstate,
                  fromPopstate: false,
                  redirectDepth: redirectDepth + 1,
                  isInitial,
                  targetMemoryIndex,
                  _rootPendingNav: initialPendingNav,
                });
              }
              return runGuardsFrom(i + 1);
            },
            (err) => {
              if (myAttemptId !== navAttemptId) return current.peek();
              return handleGuardError(err);
            }
          );
        }

        if (res === false) {
          wasCancelled = true;
          return Promise.resolve(handleCancel());
        }
        if (typeof res === 'string') {
          return navigate(res, {
            replace: replace || fromPopstate,
            fromPopstate: false,
            redirectDepth: redirectDepth + 1,
            isInitial,
            targetMemoryIndex,
            _rootPendingNav: initialPendingNav,
          });
        }
      }
      return finishAfterGuards();
    };

    const guardResult = runGuardsFrom(0);
    if (myAttemptId === navAttemptId) {
      if (wasCancelled && from !== null) {
        if (_rootPendingNav !== undefined) {
          pendingNav = initialPendingNav;
        }
      } else if (isAsyncGuard) {
        /** @type {Promise<any>} */
        const myPending = guardResult.then((state) => {
          if (wasCancelled && from !== null) {
            if (pendingNav === myPending) {
              pendingNav = initialPendingNav;
            }
            return pendingNav;
          }
          if (pendingNav !== myPending) {
            return pendingNav;
          }
          return state;
        });
        pendingNav = myPending;
      } else {
        pendingNav = guardResult;
      }
    }
    return guardResult;
  }

  /**
   * Navigate to a new path, pushing an entry onto history.
   * @param {string} path
   */
  function push(path) {
    return navigate(path, { replace: false });
  }

  /**
   * Navigate to a new path, replacing the current history entry.
   * @param {string} path
   */
  function replace(path) {
    return navigate(path, { replace: true });
  }

  /**
   * Navigate one step back in history.
   */
  function back() {
    if (mode !== 'memory' && hasBrowserHistory()) {
      window.history.back();
      return;
    }
    if (memoryIndex > 0) {
      const nextIdx = memoryIndex - 1;
      const prevPath = memoryStack[nextIdx];
      return navigate(prevPath, { replace: true, fromPopstate: true, targetMemoryIndex: nextIdx });
    }
  }

  /**
   * Resolves when the current (or initial) navigation settles.
   */
  function isReady() {
    return pendingNav;
  }

  const router = {
    name: '@nulweld/router',
    version: VERSION,
    routes,
    base: normalizedBase,
    mode,
    fallback,
    current,
    push,
    replace,
    back,
    resolve,
    prefetch,
    isReady,
    /** @internal */
    _syncHead(headPlugin) {
      const hp = headPlugin || (resolveInstalledHead ? resolveInstalledHead() : null);
      syncRouteHeadIfNeeded(hp, current.peek(), true);
    },
    /**
     * Install the router plugin into a Nulweld app instance.
     * @param {any} app
     */
    install(app) {
      app.provide(ROUTER_TOKEN, router);
      app._router = router;

      const resolveAppHead = () => app._head || (app.context ? app.context.get(HEAD_TOKEN) : null);
      resolveInstalledHead = resolveAppHead;

      /** @type {(() => void) | null} */
      let disposeHeadEffect = null;

      // Sync initial settled route head once if HEAD_TOKEN is already installed
      const initialHead = resolveAppHead();
      if (initialHead) {
        syncRouteHeadIfNeeded(initialHead, current.peek());
      }

      // Ensure route head is synced right before first render/SSR pass (covers reverse install or async isReady)
      if (typeof app.onInit === 'function') {
        app.onInit(() => {
          const hp = resolveAppHead();
          if (hp) {
            syncRouteHeadIfNeeded(hp, current.peek());
          }
        });
      }

      // Attach reactive head sync ONLY on mount so SSR requests never leak effect subscriptions
      if (typeof app.onMount === 'function') {
        app.onMount(() => {
          disposeHeadEffect = effect(() => {
            const st = current.value;
            const hp = resolveAppHead();
            if (!hp || !st || st.loading === true) return;
            if (hp === lastSyncedHead && st === lastSyncedState) {
              if (hasDynamicRouteHead(st)) {
                syncRouteHead(hp, st, { preservePage: true });
              }
              return;
            }
            syncRouteHead(hp, st);
          });
          return () => {
            if (disposeHeadEffect) {
              disposeHeadEffect();
              disposeHeadEffect = null;
            }
          };
        });
      }

      const abortPending = () => {
        if (disposeHeadEffect) {
          disposeHeadEffect();
          disposeHeadEffect = null;
        }
        lastSyncedHead = null;
        lastSyncedState = null;
        ++navAttemptId;
        ++navId;
        if (activeAbort) {
          activeAbort.abort();
          activeAbort = null;
        }
      };

      if (!hasBrowserWindow() || mode === 'memory') {
        return abortPending;
      }

      if (mode === 'history') {
        const onPopState = () => {
          const next = window.location.pathname + window.location.search + window.location.hash;
          navigate(next, { replace: true, fromPopstate: true });
        };
        window.addEventListener('popstate', onPopState);
        return () => {
          window.removeEventListener('popstate', onPopState);
          abortPending();
        };
      }

      if (mode === 'hash') {
        const onHashChange = () => {
          const rawHash = window.location.hash || '#/';
          if (pendingHashEchoes > 0 && rawHash === lastProgrammaticHash) {
            pendingHashEchoes--;
            if (pendingHashEchoes === 0) {
              lastProgrammaticHash = null;
            }
            return;
          }
          pendingHashEchoes = 0;
          lastProgrammaticHash = null;
          const next = rawHash.replace(/^#/, '') || '/';
          navigate(next, { replace: true, fromPopstate: true });
        };
        window.addEventListener('hashchange', onHashChange);
        return () => {
          window.removeEventListener('hashchange', onHashChange);
          abortPending();
        };
      }
    },
  };

  // Trigger initial guards / lazy load / loader if the initial route needs them
  if (initialNeedsPipeline) {
    navigate(startPath, { replace: true, fromPopstate: true, isInitial: true });
  }

  return router;
}

/**
 * Internal helper retrieving the active router instance from app DI context.
 */
function resolveRouter() {
  const router = inject(ROUTER_TOKEN, { optional: true });
  if (!router) {
    throw new Error('RouterView/Link requires createRouter() to be installed via app.use(router).');
  }
  return router;
}

/**
 * Renders the currently matched route component (wrapped in any matched layout components).
 * @param {{ fallback?: Function | null, loading?: any, error?: any }} [props]
 */
export function RouterView(props = {}) {
  const router = resolveRouter();
  const state = router.current.value;

  let leaf = null;

  if (state.loading && props.loading !== undefined) {
    leaf = typeof props.loading === 'function' ? h(props.loading, { route: state }) : props.loading;
  } else if (state.error && props.error !== undefined) {
    leaf =
      typeof props.error === 'function'
        ? h(props.error, { error: state.error, route: state })
        : props.error;
  } else {
    const Comp = state.component || (state.status === 404 ? (props.fallback ?? router.fallback) : null);
    if (typeof Comp === 'function') {
      leaf = h(Comp, {
        route: state,
        params: state.params,
        query: state.query,
        data: state.data,
        loading: state.loading,
        error: state.error,
      });
    }
  }

  let node = leaf;
  const layouts = state.layouts || [];
  for (let i = layouts.length - 1; i >= 0; i--) {
    const Layout = layouts[i];
    node = h(
      Layout,
      {
        route: state,
        params: state.params,
        query: state.query,
        data: state.data,
      },
      node
    );
  }

  return node;
}

/**
 * Declarative SPA navigation link with active-state styling and modifier-key safety.
 * @param {any} props
 */
export function Link(props = {}) {
  const {
    to = '/',
    class: cls,
    className,
    activeClass = 'active',
    exact = false,
    replace = false,
    prefetch = 'hover',
    onClick,
    onMouseEnter,
    onFocus,
    children,
    ...rest
  } = props;

  const router = resolveRouter();
  const state = router.current.value;
  const target = router.resolve(to);

  let isActive = false;
  if (exact || target.path === '/') {
    isActive = state.path === target.path;
  } else {
    isActive = state.path === target.path || state.path.startsWith(target.path + '/');
  }

  const baseClass = cls ?? className ?? '';
  const mergedClass = [baseClass, isActive ? activeClass : ''].filter(Boolean).join(' ');

  const triggerPrefetch = () => {
    if (prefetch === 'hover' && router.mode !== 'memory' && typeof router.prefetch === 'function') {
      router.prefetch(to);
    }
  };

  /** @param {any} e */
  function handleMouseEnter(e) {
    if (typeof onMouseEnter === 'function') onMouseEnter(e);
    triggerPrefetch();
  }

  /** @param {any} e */
  function handleFocus(e) {
    if (typeof onFocus === 'function') onFocus(e);
    triggerPrefetch();
  }

  /** @param {any} e */
  function handleClick(e) {
    if (typeof onClick === 'function') {
      onClick(e);
    }
    if (!e || e.defaultPrevented) return;
    if (e.button !== undefined && e.button !== 0) return;
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    if (rest.target && rest.target !== '_self') return;
    if (rest.download !== undefined && rest.download !== false) return;

    if (typeof e.preventDefault === 'function') {
      e.preventDefault();
    }
    if (replace) {
      router.replace(to);
    } else {
      router.push(to);
    }
  }

  const linkProps = {
    ...rest,
    href: target.href,
    class: mergedClass || undefined,
    'aria-current': isActive ? 'page' : undefined,
    onClick: handleClick,
    ...(prefetch === 'hover' || typeof onMouseEnter === 'function' ? { onMouseEnter: handleMouseEnter } : {}),
    ...(prefetch === 'hover' || typeof onFocus === 'function' ? { onFocus: handleFocus } : {}),
  };

  if (Array.isArray(children)) {
    return h('a', linkProps, ...children);
  }
  if (children !== undefined && children !== null) {
    return h('a', linkProps, children);
  }
  return h('a', linkProps);
}
