// @ts-check
/**
 * Declarative per-route rate limiting (`@Throttle`, `@SkipThrottle`, `ThrottleGuard`), the
 * decorator counterpart of the `rateLimit()` middleware. Built on the same pluggable
 * `RateLimitStore` contract, keyed per client address AND route handler.
 * Zero external dependencies.
 */

import { TooManyRequestsException } from './exceptions.js';
import { ROUTE_META_KEYS, setRouteCustomMeta } from './metadata.js';
import { MemoryRateLimitStore, resolveClientIp } from './security.js';

const MAX_IP_LENGTH = 128;

/**
 * @typedef {{ limit: number, ttlMs: number }} ThrottleLimit
 */

/**
 * @param {any} options
 * @param {string} label
 * @returns {ThrottleLimit}
 */
function normalizeThrottleOptions(options, label) {
  // Accept `{ limit, ttlMs }`, `{ limit, ttl }` (milliseconds, as in @nestjs/throttler v5+),
  // `{ limit, windowMs }` (as in `rateLimit()`), and the named form `{ default: { limit, ttl } }`.
  const raw = options && typeof options === 'object' && options.default && typeof options.default === 'object'
    ? options.default
    : options;
  const limit = raw?.limit;
  const ttlMs = raw?.ttlMs ?? raw?.ttl ?? raw?.windowMs;
  if (typeof limit !== 'number' || !Number.isFinite(limit) || limit < 0) {
    throw new RangeError(`${label}: "limit" must be a non-negative finite number, got ${String(limit)}.`);
  }
  if (typeof ttlMs !== 'number' || !Number.isFinite(ttlMs) || ttlMs <= 0) {
    throw new RangeError(`${label}: "ttlMs" must be a positive number of milliseconds, got ${String(ttlMs)}.`);
  }
  return { limit: Math.floor(limit), ttlMs };
}

/**
 * Set the rate limit of a controller or route handler, enforced by `ThrottleGuard`:
 * `@Throttle({ limit: 10, ttlMs: 60_000 })` allows 10 requests per minute per client and handler.
 * @param {{ limit: number, ttlMs?: number, ttl?: number, windowMs?: number } | { default: { limit: number, ttlMs?: number, ttl?: number } }} options
 */
export function Throttle(options) {
  const normalized = normalizeThrottleOptions(options, '@Throttle()');
  return (/** @type {any} */ target, /** @type {string | symbol | undefined} */ propertyKey) => {
    setRouteCustomMeta(target, ROUTE_META_KEYS.THROTTLE, normalized, propertyKey);
  };
}

/**
 * Exempt a controller or route handler from `ThrottleGuard` (`@SkipThrottle()`), or re-enable it
 * on one handler of an exempt controller (`@SkipThrottle(false)`).
 * @param {boolean} [skip=true]
 */
export function SkipThrottle(skip = true) {
  return (/** @type {any} */ target, /** @type {string | symbol | undefined} */ propertyKey) => {
    setRouteCustomMeta(target, ROUTE_META_KEYS.SKIP_THROTTLE, skip !== false, propertyKey);
  };
}

/** 429 raised by `ThrottleGuard` (same wording as `@nestjs/throttler`). */
export class ThrottlerException extends TooManyRequestsException {
  /**
   * @param {string} [detail]
   * @param {any} [options]
   */
  constructor(detail = 'ThrottlerException: Too Many Requests', options = {}) {
    super(detail, options);
  }
}

/**
 * Guard enforcing `@Throttle()` limits (and a default limit for every other route) per client
 * address and route handler. Register it globally, before authentication guards, so a flood is
 * refused before any credential work:
 *
 *   app.useGlobalGuards(new ThrottleGuard({ limit: 120, ttlMs: 60_000 }), AuthGuard);
 *
 * The window is fixed: it opens at a key's first request and the key is refused from request
 * `limit + 1` until the window ends. Responses carry `X-RateLimit-Limit`, `X-RateLimit-Remaining`
 * and `X-RateLimit-Reset` (seconds); a refusal adds `Retry-After`.
 */
export class ThrottleGuard {
  /**
   * @param {{
   *   limit?: number,
   *   ttlMs?: number,
   *   ttl?: number,
   *   store?: { increment: (key: string, windowMs: number, limit?: number) => ({ count: number, resetTime: number } | Promise<{ count: number, resetTime: number }>), close?: () => any },
   *   keyGenerator?: (ctx: any) => string,
   *   trustProxy?: boolean | number | ((ip: string, hopIndex: number) => boolean),
   *   skipIf?: (ctx: any) => boolean | Promise<boolean>,
   *   maxKeys?: number,
   *   message?: string,
   * }} [options]
   */
  constructor(options = {}) {
    this.defaults = normalizeThrottleOptions(
      { limit: options.limit ?? 120, ttlMs: options.ttlMs ?? options.ttl ?? 60_000 },
      'ThrottleGuard',
    );
    this._ownsStore = !options.store;
    this.store = options.store || new MemoryRateLimitStore({ maxKeys: options.maxKeys ?? 100_000 });
    this.keyGenerator = typeof options.keyGenerator === 'function' ? options.keyGenerator : null;
    this.trustProxy = options.trustProxy || false;
    this.skipIf = typeof options.skipIf === 'function' ? options.skipIf : null;
    this.message = options.message;
    /** @type {WeakMap<object, number>} */
    this._routeIds = new WeakMap();
    this._nextRouteId = 1;
  }

  /**
   * @param {any} ctx
   * @returns {string}
   */
  _clientKey(ctx) {
    if (this.keyGenerator) return String(this.keyGenerator(ctx));
    const ip = this.trustProxy
      ? resolveClientIp(ctx.ip, ctx.request?.headers?.get?.('x-forwarded-for'), this.trustProxy)
      : ctx.ip;
    return String(ip ?? '').slice(0, MAX_IP_LENGTH);
  }

  /**
   * @param {any} ctx
   * @returns {Promise<boolean>}
   */
  async canActivate(ctx) {
    const meta = (ctx && ctx.meta) || {};
    if (meta[ROUTE_META_KEYS.SKIP_THROTTLE] === true) return true;
    if (this.skipIf && (await this.skipIf(ctx))) return true;

    const { limit, ttlMs } = meta[ROUTE_META_KEYS.THROTTLE] || this.defaults;

    // One counter per route handler: a busy endpoint never spends another endpoint's budget.
    // WebSocket upgrades (no HTTP route) share one counter per gateway path.
    let routeId = '0';
    const route = ctx?.route;
    if (route && typeof route === 'object') {
      let id = this._routeIds.get(route);
      if (id === undefined) {
        id = this._nextRouteId++;
        this._routeIds.set(route, id);
      }
      routeId = String(id);
    } else if (typeof ctx?.pathname === 'string') {
      routeId = `ws:${ctx.pathname.slice(0, 128)}`;
    }

    const { count, resetTime } = await this.store.increment(`${this._clientKey(ctx)}|${routeId}`, ttlMs, limit);
    const resetSeconds = Math.max(1, Math.ceil((resetTime - Date.now()) / 1000));
    const headers = {
      'X-RateLimit-Limit': String(limit),
      'X-RateLimit-Remaining': String(Math.max(0, limit - count)),
      'X-RateLimit-Reset': String(resetSeconds),
    };

    if (count > limit) {
      throw new ThrottlerException(this.message, {
        headers: { ...headers, 'Retry-After': String(resetSeconds) },
      });
    }
    if (typeof ctx?.setHeader === 'function') {
      for (const [name, value] of Object.entries(headers)) ctx.setHeader(name, value);
    }
    return true;
  }

  /** Release the built-in store's timer (called on application shutdown). */
  onModuleDestroy() {
    if (this._ownsStore && typeof (/** @type {any} */ (this.store)).close === 'function') {
      /** @type {any} */ (this.store).close();
    }
  }
}
