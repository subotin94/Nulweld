// @ts-check
/**
 * Compiled per-HTTP-method Radix Tree Router + Node 24 `URLPattern` fallback
 * for regex-constrained routes and middleware path matching.
 * Supports automatic 404 / 405 + `Allow` header discovery.
 * Zero external dependencies.
 */

import { createURLPattern } from './compat.js';

/**
 * Normalize a route path: ensure leading `/`, collapse double slashes, strip trailing `/` (except root `/`).
 * @param {string} rawPath
 * @returns {string}
 */
export function normalizePath(rawPath) {
  if (!rawPath || typeof rawPath !== 'string') return '/';
  const len = rawPath.length;
  if (len === 1) return rawPath === '/' ? '/' : '/' + rawPath.trim();
  const lastCode = rawPath.charCodeAt(len - 1);
  if (
    rawPath.charCodeAt(0) === 47 /* '/' */ &&
    lastCode !== 47 &&
    lastCode > 32 &&
    lastCode < 127 &&
    rawPath.indexOf('//') === -1
  ) {
    return rawPath;
  }
  let p = rawPath.trim();
  if (!p.startsWith('/')) p = '/' + p;
  if (p.indexOf('//') !== -1) p = p.replace(/\/{2,}/g, '/');
  if (p.length > 1 && p.endsWith('/')) p = p.slice(0, -1);
  return p;
}

/**
 * Join multiple path segments (`prefix`, `version`, `routePath`) into a clean normalized path.
 * @param {...(string | undefined | null)} parts
 * @returns {string}
 */
export function joinPaths(...parts) {
  const joined = parts
    .filter((p) => typeof p === 'string' && p.length > 0)
    .map((p) => p.replace(/^\/+|\/+$/g, ''))
    .filter((p) => p.length > 0)
    .join('/');
  return normalizePath('/' + joined);
}

/**
 * Detect whether a route path uses advanced URLPattern syntax (regex constraints, optional markers,
 * inline params inside a segment like `/files/:name.:ext`) that should use `URLPattern`.
 * @param {string} pathStr
 * @returns {boolean}
 */
function requiresURLPattern(pathStr) {
  if (pathStr.includes('(') || pathStr.includes('?') || pathStr.includes('+')) return true;
  const segments = pathStr === '/' ? [] : pathStr.slice(1).split('/');
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    if (seg.startsWith(':')) {
      // Inline suffix like `:id.json` requires URLPattern
      if (!/^:[A-Za-z0-9_$]+$/.test(seg)) return true;
    } else if (seg.includes(':')) {
      return true;
    } else if (seg.includes('*')) {
      // Wildcard only in last segment for fast radix tree
      if (i !== segments.length - 1 || (seg !== '*' && !/^\*[A-Za-z0-9_$]+$/.test(seg))) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Create a Radix Tree node.
 */
function createRadixNode() {
  return {
    /** @type {Map<string, any>} */
    staticChildren: new Map(),
    /** @type {any | null} */
    paramChild: null,
    /** @type {any | null} */
    wildcardChild: null,
    /** @type {{ route: any, paramNames: string[] } | null} */
    routeEntry: null,
  };
}

const BAD_URI_ENCODING = Symbol('nulweld.router.badUriEncoding');

/**
 * Strictly decode a URI path segment; returns `BAD_URI_ENCODING` on malformed percent-encoding
 * (e.g. `%ZZ`, truncated UTF-8 `%E0%A4%A`, or overlong UTF-8 `%c0%af`).
 * @param {string} seg
 * @returns {string | typeof BAD_URI_ENCODING}
 */
function decodeSegmentStrict(seg) {
  if (!seg.includes('%')) return seg;
  try {
    return decodeURIComponent(seg);
  } catch {
    return BAD_URI_ENCODING;
  }
}

/**
 * Compute a canonical structural signature for a route path so structurally identical
 * Radix routes with different parameter names (`/users/:id` vs `/users/:userId`,
 * `/files/*a` vs `/files/*b`) collide and deduplicate consistently.
 * @param {string} rawPath
 * @returns {string}
 */
export function canonicalRouteSignature(rawPath) {
  const path = normalizePath(rawPath);
  if (requiresURLPattern(path)) return path;
  if (path === '/') return '/';
  const segments = path.slice(1).split('/');
  /** @type {string[]} */
  const out = [];
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    if (seg.startsWith('*')) {
      out.push('*');
      break;
    }
    out.push(seg.startsWith(':') ? ':' : seg);
  }
  return '/' + out.join('/');
}

const UNRESERVED_ESCAPE_RE = /%(?:2[DdEe]|3[0-9]|[46][1-9A-Fa-f]|[57][0-9Aa]|5[Ff]|7[Ee])/g;

/**
 * RFC 3986 section 6.2.2.2 normalization: decode percent-escapes of unreserved characters
 * (`A-Z a-z 0-9 - . _ ~`), which are equivalent to the literal character. Without it
 * `/users/m%65` would miss the static `/users/me` route and fall through to `/users/:id`
 * with `id = "me"`, swapping the two routes' guards. Reserved escapes (`%2F`, `%3F`, ...)
 * and non-ASCII bytes are left untouched.
 * @param {string} pathname
 * @returns {string}
 */
function normalizeUnreservedEscapes(pathname) {
  if (!pathname.includes('%')) return pathname;
  return pathname.replace(UNRESERVED_ESCAPE_RE, (esc) => String.fromCharCode(parseInt(esc.slice(1), 16)));
}

/**
 * Look up a static child by its raw segment first, then by its decoded form, so a route
 * registered as `/über` or `/my page` matches the encoded path a client actually sends.
 * A decoded segment containing `/` never matches: it is not a single segment.
 * @param {Map<string, any>} staticChildren
 * @param {string} seg
 */
function getStaticChild(staticChildren, seg) {
  const direct = staticChildren.get(seg);
  if (direct || !seg.includes('%')) return direct;
  const decoded = decodeSegmentStrict(seg);
  if (decoded === BAD_URI_ENCODING || decoded === seg || decoded.includes('/')) return undefined;
  return staticChildren.get(decoded);
}

/** @type {Map<string, ReturnType<typeof createURLPattern>>} */
const compiledPatternCache = new Map();
const MAX_PATTERN_CACHE_SIZE = 1000;

/**
 * Retrieve (or compile and cache) a `URLPattern` for a pathname pattern string.
 * @param {string} pathname
 */
function getCachedURLPattern(pathname) {
  let pat = compiledPatternCache.get(pathname);
  if (pat) return pat;
  pat = createURLPattern({ pathname });
  if (compiledPatternCache.size >= MAX_PATTERN_CACHE_SIZE) {
    const oldest = compiledPatternCache.keys().next().value;
    if (oldest !== undefined) compiledPatternCache.delete(oldest);
  }
  compiledPatternCache.set(pathname, pat);
  return pat;
}

/**
 * Match a pathname against a middleware path pattern (string, RegExp, URLPattern, or array).
 * Trailing `/*` patterns (e.g. `'/prefix/*'`) match BOTH `'/prefix'` and `'/prefix/...'`.
 * `'/*'` and `'*'` match all paths; `'/'` matches only `'/'` unless `{ exactRoot: false }` is passed.
 * @param {string | RegExp | { test: (x: any) => boolean } | Array<any>} pattern
 * @param {string} pathname
 * @param {{ exactRoot?: boolean }} [opts]
 * @returns {boolean}
 */
export function matchPathPattern(pattern, pathname, opts = undefined) {
  if (!pattern) return true;
  if (Array.isArray(pattern)) {
    return pattern.some((p) => Boolean(p) && matchPathPattern(p, pathname, opts));
  }
  const normalized = normalizePath(pathname);
  if (pattern instanceof RegExp) {
    if (pattern.global || pattern.sticky) {
      pattern.lastIndex = 0;
    }
    return pattern.test(normalized);
  }
  if (typeof pattern === 'object' && typeof pattern.test === 'function') {
    return Boolean(pattern.test({ pathname: normalized }));
  }
  if (typeof pattern === 'string') {
    const p = normalizePath(pattern);
    if (p === '/*' || p === '*') return true;
    if (p === '/') {
      return opts?.exactRoot === false ? true : normalized === '/';
    }
    if (!/[*:(?+]/.test(p)) {
      return normalized === p || normalized.startsWith(p + '/');
    }
    if (p.endsWith('/*')) {
      const base = p.slice(0, -2);
      if (base && !/[*:(?+]/.test(base)) {
        return normalized === base || normalized.startsWith(base + '/');
      }
      if (base && getCachedURLPattern(base).test({ pathname: normalized })) {
        return true;
      }
    }
    return Boolean(getCachedURLPattern(p).test({ pathname: normalized }));
  }
  return false;
}

/**
 * High-performance HTTP Router combining a compiled per-method Radix Tree
 * with Node 24 `URLPattern` fallback for constrained routes.
 */
export class Router {
  constructor() {
    /** @type {Map<string, any>} */
    this._trees = new Map();
    /** @type {Map<string, Map<string, { route: any, paramNames: string[] }>>} */
    this._staticRoutes = new Map();
    /** @type {Map<string, Array<{ pattern: any, rawPath: string, route: any }>>} */
    this._patternRoutes = new Map();
    /** @type {Array<any>} */
    this._allRoutes = [];
    /** @type {string[]} */
    this._allMethods = [];
    /** @type {string[]} */
    this._captureScratch = [];
  }

  /**
   * Register a route for an HTTP method + path.
   * @param {string} method
   * @param {string} rawPath
   * @param {any} routeRecord
   */
  add(method, rawPath, routeRecord) {
    const m = String(method || 'GET').toUpperCase();
    const path = normalizePath(rawPath);
    if (!this._allMethods.includes(m)) {
      this._allMethods.push(m);
    }
    const sig = canonicalRouteSignature(path);
    const allIdx = this._allRoutes.findIndex((r) => r.method === m && canonicalRouteSignature(r.path) === sig);
    if (allIdx !== -1) {
      this._allRoutes[allIdx] = { method: m, path, route: routeRecord };
    } else {
      this._allRoutes.push({ method: m, path, route: routeRecord });
    }

    if (requiresURLPattern(path)) {
      let list = this._patternRoutes.get(m);
      if (!list) {
        list = [];
        this._patternRoutes.set(m, list);
      }
      const entry = {
        pattern: createURLPattern({ pathname: path }),
        rawPath: path,
        route: routeRecord,
      };
      const patIdx = list.findIndex((e) => e.rawPath === path);
      if (patIdx !== -1) {
        list[patIdx] = entry;
      } else {
        list.push(entry);
      }
      return;
    }

    let root = this._trees.get(m);
    if (!root) {
      root = createRadixNode();
      this._trees.set(m, root);
    }

    const segments = path === '/' ? [] : path.slice(1).split('/');
    /** @type {string[]} */
    const paramNames = [];
    let isPureStatic = true;
    let cur = root;
    for (let i = 0; i < segments.length; i++) {
      const seg = segments[i];
      if (seg.startsWith('*')) {
        isPureStatic = false;
        const name = seg.length > 1 ? seg.slice(1) : 'wildcard';
        paramNames.push(name);
        if (!cur.wildcardChild) {
          cur.wildcardChild = createRadixNode();
        }
        cur = cur.wildcardChild;
        break;
      } else if (seg.startsWith(':')) {
        isPureStatic = false;
        const name = seg.slice(1);
        paramNames.push(name);
        if (!cur.paramChild) {
          cur.paramChild = createRadixNode();
        }
        cur = cur.paramChild;
      } else {
        let next = cur.staticChildren.get(seg);
        if (!next) {
          next = createRadixNode();
          cur.staticChildren.set(seg, next);
        }
        cur = next;
      }
    }
    const routeEntry = { route: routeRecord, paramNames };
    cur.routeEntry = routeEntry;

    if (isPureStatic) {
      let staticMap = this._staticRoutes.get(m);
      if (!staticMap) {
        staticMap = new Map();
        this._staticRoutes.set(m, staticMap);
      }
      staticMap.set(path, routeEntry);
    }
  }

  /**
   * Match an exact static path in the Radix Tree (highest precedence).
   * @param {any} root
   * @param {string[]} segments
   * @returns {{ route: any, paramNames: string[] } | null}
   */
  _matchStaticRadix(root, segments) {
    let cur = root;
    for (let i = 0; i < segments.length; i++) {
      cur = getStaticChild(cur.staticChildren, segments[i]);
      if (!cur) return null;
    }
    return cur.routeEntry || null;
  }

  /**
   * Match a specific method with strict precedence:
   * 1. Exact static Radix route
   * 2. Constrained `URLPattern` routes (e.g. `/:id(\d+)`)
   * 3. Dynamic Radix `:param` -> `*wildcard` routes
   * @param {string} method
   * @param {string} rawPathname
   * @param {boolean} [isHeadFallback]
   * @returns {{ matched: true, route: any, params: Record<string, string>, isHeadFallback: boolean } | null}
   */
  _matchMethod(method, rawPathname, isHeadFallback = false) {
    const hasPercent = rawPathname.indexOf('%') !== -1;

    // Fast path when no percent-escapes are present: O(1) static lookup + zero-split Radix walk
    if (!hasPercent) {
      // 1. Exact static match (highest specificity)
      const staticMap = this._staticRoutes.get(method);
      if (staticMap) {
        const staticEntry = staticMap.get(rawPathname);
        if (staticEntry) {
          return { matched: true, route: staticEntry.route, params: Object.create(null), isHeadFallback };
        }
      }

      // 2. Regex-constrained / inline URLPattern routes beat unconstrained `:param` / `*wildcard`
      const patterns = this._patternRoutes.get(method);
      if (patterns && patterns.length > 0) {
        for (let i = 0; i < patterns.length; i++) {
          const entry = patterns[i];
          const execRes = entry.pattern.exec({ pathname: rawPathname });
          if (execRes) {
            /** @type {Record<string, string>} */
            const params = Object.create(null);
            const groups = execRes.pathname?.groups || {};
            for (const key of Object.keys(groups)) {
              if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
              const val = groups[key];
              if (val !== undefined) {
                params[key] = val;
              }
            }
            return { matched: true, route: entry.route, params, isHeadFallback };
          }
        }
      }

      // 3. Dynamic Radix `:param` -> `*wildcard` search (zero split allocation)
      const root = this._trees.get(method);
      if (root) {
        const captured = this._captureScratch;
        captured.length = 0;
        const matchedEntry = this._searchRadixSpan(root, rawPathname, 1, rawPathname.length, captured);
        if (matchedEntry) {
          /** @type {Record<string, string>} */
          const params = Object.create(null);
          const paramNames = matchedEntry.paramNames;
          for (let i = 0; i < paramNames.length; i++) {
            const name = paramNames[i];
            if (name === '__proto__' || name === 'constructor' || name === 'prototype') continue;
            params[name] = captured[i] ?? '';
          }
          captured.length = 0;
          return { matched: true, route: matchedEntry.route, params, isHeadFallback };
        }
        captured.length = 0;
      }

      return null;
    }

    const pathname = normalizeUnreservedEscapes(rawPathname);
    const root = this._trees.get(method);
    const segments = pathname === '/' ? [] : pathname.slice(1).split('/');

    // 1. Exact static match (highest specificity)
    if (root) {
      const staticEntry = this._matchStaticRadix(root, segments);
      if (staticEntry) {
        return { matched: true, route: staticEntry.route, params: Object.create(null), isHeadFallback };
      }
    }

      // 2. Regex-constrained / inline URLPattern routes beat unconstrained `:param` / `*wildcard`
    const patterns = this._patternRoutes.get(method);
    if (patterns && patterns.length > 0) {
      for (let i = 0; i < patterns.length; i++) {
        const entry = patterns[i];
        const execRes = entry.pattern.exec({ pathname });
        if (execRes) {
          /** @type {Record<string, string>} */
          const params = Object.create(null);
          const groups = execRes.pathname?.groups || {};
          for (const key of Object.keys(groups)) {
            if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
            const val = groups[key];
            if (val !== undefined) {
              const decoded = decodeSegmentStrict(val);
              if (decoded === BAD_URI_ENCODING) {
                return {
                  matched: false,
                  status: 400,
                  badUrl: true,
                  allowedMethods: [],
                  message: `Failed to decode route parameter "${key}"`,
                };
              }
              params[key] = decoded;
            }
          }
          return { matched: true, route: entry.route, params, isHeadFallback };
        }
      }
    }

    // 3. Dynamic Radix `:param` -> `*wildcard` search
    if (root) {
      const captured = this._captureScratch;
      captured.length = 0;
      const matchedEntry = this._searchRadix(root, segments, 0, captured);
      if (matchedEntry) {
        /** @type {Record<string, string>} */
        const params = Object.create(null);
        const paramNames = matchedEntry.paramNames;
        for (let i = 0; i < paramNames.length; i++) {
          const name = paramNames[i];
          const rawVal = captured[i];
          if (rawVal === BAD_URI_ENCODING) {
            captured.length = 0;
            return {
              matched: false,
              status: 400,
              badUrl: true,
              allowedMethods: [],
              message: `Failed to decode route parameter "${name}"`,
            };
          }
          if (name === '__proto__' || name === 'constructor' || name === 'prototype') continue;
          params[name] = rawVal ?? '';
        }
        captured.length = 0;
        return { matched: true, route: matchedEntry.route, params, isHeadFallback };
      }
      captured.length = 0;
    }

    return null;
  }

  /**
   * Zero-split recursive Radix search over an unescaped pathname string (`pos` starts at 1).
   * Preserves exact static -> param -> wildcard priority and full backtracking.
   * @param {any} node
   * @param {string} pathname
   * @param {number} pos
   * @param {number} len
   * @param {string[]} captured
   * @returns {{ route: any, paramNames: string[] } | null}
   */
  _searchRadixSpan(node, pathname, pos, len, captured) {
    if (pos >= len) {
      if (node.routeEntry) return node.routeEntry;
      if (node.wildcardChild && node.wildcardChild.routeEntry) {
        captured.push('');
        return node.wildcardChild.routeEntry;
      }
      return null;
    }

    const slash = pathname.indexOf('/', pos);
    const segEnd = slash === -1 ? len : slash;
    const nextPos = slash === -1 ? len : slash + 1;
    const seg = pathname.slice(pos, segEnd);

    // 1. Exact static match (highest specificity)
    if (node.staticChildren.size > 0) {
      const staticNext = node.staticChildren.get(seg);
      if (staticNext) {
        const found = this._searchRadixSpan(staticNext, pathname, nextPos, len, captured);
        if (found) return found;
      }
    }

    // 2. Named parameter `:param`
    if (node.paramChild) {
      captured.push(seg);
      const found = this._searchRadixSpan(node.paramChild, pathname, nextPos, len, captured);
      if (found) return found;
      captured.pop();
    }

    // 3. Wildcard `*`
    if (node.wildcardChild && node.wildcardChild.routeEntry) {
      captured.push(pathname.slice(pos));
      return node.wildcardChild.routeEntry;
    }

    return null;
  }

  /**
   * Recursive Radix search with static -> param -> wildcard priority and clean backtracking.
   * Captures positional parameter values so sibling routes sharing depth with different
   * param names (`/users/:userId/posts` vs `/users/:id/comments`) never clobber each other.
   * @param {any} node
   * @param {string[]} segments
   * @param {number} idx
   * @param {string[]} captured
   * @returns {{ route: any, paramNames: string[] } | null}
   */
  _searchRadix(node, segments, idx, captured) {
    if (idx === segments.length) {
      if (node.routeEntry) return node.routeEntry;
      if (node.wildcardChild && node.wildcardChild.routeEntry) {
        captured.push('');
        return node.wildcardChild.routeEntry;
      }
      return null;
    }

    const seg = segments[idx];

    // 1. Exact static match (highest specificity)
    const staticNext = getStaticChild(node.staticChildren, seg);
    if (staticNext) {
      const found = this._searchRadix(staticNext, segments, idx + 1, captured);
      if (found) return found;
    }

    // 2. Named parameter `:param`
    if (node.paramChild) {
      captured.push(/** @type {any} */ (decodeSegmentStrict(seg)));
      const found = this._searchRadix(node.paramChild, segments, idx + 1, captured);
      if (found) return found;
      captured.pop();
    }

    // 3. Wildcard `*`
    if (node.wildcardChild && node.wildcardChild.routeEntry) {
      /** @type {string[]} */
      const decodedParts = [];
      let bad = false;
      for (let i = idx; i < segments.length; i++) {
        const d = decodeSegmentStrict(segments[i]);
        if (d === BAD_URI_ENCODING) {
          bad = true;
          break;
        }
        decodedParts.push(d);
      }
      captured.push(/** @type {any} */ (bad ? BAD_URI_ENCODING : decodedParts.join('/')));
      return node.wildcardChild.routeEntry;
    }

    return null;
  }

  /**
   * Match an incoming HTTP method and pathname.
   * Returns:
   * - `{ matched: true, route, params, isHeadFallback }` on match
   * - `{ matched: false, status: 405, allowedMethods }` if path exists on other methods
   * - `{ matched: false, status: 404, allowedMethods: [] }` if path does not exist
   * @param {string} method
   * @param {string} rawPathname
   */
  match(method, rawPathname) {
    const m =
      method === 'GET' ||
      method === 'POST' ||
      method === 'PUT' ||
      method === 'PATCH' ||
      method === 'DELETE' ||
      method === 'HEAD' ||
      method === 'OPTIONS'
        ? method
        : String(method || 'GET').toUpperCase();
    const pathname = normalizePath(rawPathname);

    const exact = this._matchMethod(m, pathname, false);
    if (exact) {
      return exact;
    }

    // Standard HTTP HEAD fallback to GET
    if (m === 'HEAD') {
      const getMatch = this._matchMethod('GET', pathname, true);
      if (getMatch) {
        return getMatch;
      }
    }

    // Probe all registered methods to distinguish 405 Method Not Allowed from 404 Not Found
    /** @type {Set<string>} */
    const allowed = new Set();
    /** @type {any} */
    let badUrlProbe = null;
    const allMethods = this._allMethods;
    for (let i = 0; i < allMethods.length; i++) {
      const candidate = allMethods[i];
      if (candidate === m) continue;
      const probe = this._matchMethod(candidate, pathname);
      if (probe?.matched) {
        allowed.add(candidate);
        if (candidate === 'GET') allowed.add('HEAD');
      } else if (probe?.badUrl && !badUrlProbe) {
        badUrlProbe = probe;
      }
    }

    if (allowed.size > 0) {
      return {
        matched: false,
        status: 405,
        allowedMethods: [...allowed].sort(),
      };
    }

    if (badUrlProbe) {
      return badUrlProbe;
    }

    return {
      matched: false,
      status: 404,
      allowedMethods: [],
    };
  }
}
