// @ts-check
/**
 * `HealthModule` & `HealthService` — Exposes `/health/live` and `/health/ready`
 * endpoints executing registered liveness/readiness indicator probes (including DB ping).
 * Zero external dependencies.
 */

import { isProductionEnv } from './compat.js';
import { createToken, inject } from './di.js';
import { defineModule } from './module.js';
import { defineController, route } from './controller.js';

export const HEALTH_OPTIONS = createToken('HEALTH_OPTIONS');

/**
 * Health check coordinator running registered readiness probes with timeout protection.
 */
export class HealthService {
  /**
   * @param {{
   *   timeoutMs?: number,
   *   exposeDetails?: boolean,
   *   indicators?: Array<{ name: string, check: (signal: AbortSignal) => any | Promise<any> }>,
   * }} [options]
   */
  constructor(options = {}) {
    this.timeoutMs = options.timeoutMs ?? 5000;
    this.exposeDetails = options.exposeDetails;
    /** @type {Map<string, (signal: AbortSignal) => any | Promise<any>>} */
    this._indicators = new Map();
    for (const ind of options.indicators || []) {
      if (ind && ind.name && typeof ind.check === 'function') {
        this._indicators.set(ind.name, ind.check);
      }
    }
  }

  /**
   * Register a custom readiness probe (e.g. database ping, queue health, disk space).
   * @param {string} name
   * @param {(signal: AbortSignal) => any | Promise<any>} checkFn
   */
  registerIndicator(name, checkFn) {
    if (!name || typeof checkFn !== 'function') {
      throw new TypeError('registerIndicator(name, checkFn) requires a name and probe function.');
    }
    this._indicators.set(name, checkFn);
  }

  /** @param {string} name */
  unregisterIndicator(name) {
    this._indicators.delete(name);
  }

  /**
   * Liveness check (always fast, no external I/O).
   */
  checkLiveness() {
    return {
      status: 'ok',
      uptimeSec: Math.round(process.uptime()),
      timestamp: new Date().toISOString(),
    };
  }

  /**
   * Execute all registered readiness indicators in parallel with timeout enforcement.
   * Redacts raw error strings and internal details when running in production (unless `exposeDetails: true`).
   */
  async checkReadiness() {
    const exposeDetails = this.exposeDetails ?? !isProductionEnv();
    /** @type {Record<string, { status: 'up' | 'down', durationMs: number, details?: any, error?: string }>} */
    const checks = {};
    let allHealthy = true;

    const entries = [...this._indicators.entries()];
    await Promise.all(
      entries.map(async ([name, checkFn]) => {
        const started = performance.now();
        const ac = new AbortController();
        let timer;
        try {
          const timeoutPromise = new Promise((_, reject) => {
            timer = setTimeout(() => {
              const timeoutErr = new Error(`Health indicator "${name}" timed out after ${this.timeoutMs}ms`);
              reject(timeoutErr);
              try {
                ac.abort(timeoutErr);
              } catch {
                // Ignore synchronous errors thrown by user abort listeners
              }
            }, this.timeoutMs);
            timer.unref();
          });

          const raw = await Promise.race([
            Promise.resolve().then(() => checkFn(ac.signal)),
            timeoutPromise,
          ]);
          const durationMs = Number((performance.now() - started).toFixed(2));

          if (raw === false || (raw && typeof raw === 'object' && raw.status === 'down')) {
            allHealthy = false;
            checks[name] = {
              status: 'down',
              durationMs,
              ...(exposeDetails && raw && typeof raw === 'object' && raw.details !== undefined ? { details: raw.details } : {}),
              ...(exposeDetails && raw && typeof raw === 'object' && raw.error ? { error: String(raw.error) } : {}),
            };
          } else {
            checks[name] = {
              status: 'up',
              durationMs,
              ...(exposeDetails && raw && typeof raw === 'object' && raw.details !== undefined ? { details: raw.details } : {}),
            };
          }
        } catch (err) {
          allHealthy = false;
          checks[name] = {
            status: 'down',
            durationMs: Number((performance.now() - started).toFixed(2)),
            ...(exposeDetails ? { error: /** @type {Error} */ (err)?.message || String(err) } : {}),
          };
        } finally {
          if (timer) clearTimeout(timer);
        }
      })
    );

    return {
      ok: allHealthy,
      body: {
        status: allHealthy ? 'ok' : 'error',
        checks,
        timestamp: new Date().toISOString(),
      },
    };
  }
}

/**
 * Dynamic `HealthModule` mounting `/health/live` and `/health/ready` (marked `public: true`).
 */
export const HealthModule = {
  /**
   * @param {{
   *   path?: string,
   *   livePath?: string,
   *   readyPath?: string,
   *   timeoutMs?: number,
   *   exposeDetails?: boolean,
   *   indicators?: Array<{ name: string, check: (signal: AbortSignal) => any | Promise<any> }>,
   *   guards?: any[],
   *   public?: boolean,
   *   global?: boolean,
   * }} [options]
   */
  forRoot(options = {}) {
    const basePath = options.path || '/health';
    const livePath = options.livePath || '/live';
    const readyPath = options.readyPath || '/ready';
    const isGlobal = options.global ?? true;
    const guards = Array.isArray(options.guards) ? [...options.guards] : [];
    const isPublic = typeof options.public === 'boolean' ? options.public : guards.length === 0;

    const HealthController = defineController(basePath, {
      name: 'HealthController',
      tags: ['Health'],
      guards,
      meta: isPublic ? { isPublic: true } : {},
      setup() {
        const healthService = inject(HealthService);
        return {
          live: route.get(livePath, {
            summary: 'Liveness probe',
            public: isPublic,
            headers: { 'cache-control': 'no-store' },
            handler: () => healthService.checkLiveness(),
          }),
          ready: route.get(readyPath, {
            summary: 'Readiness probe',
            public: isPublic,
            headers: { 'cache-control': 'no-store' },
            handler: async () => {
              const res = await healthService.checkReadiness();
              return new Response(JSON.stringify(res.body), {
                status: res.ok ? 200 : 503,
                headers: {
                  'content-type': 'application/json; charset=utf-8',
                  'cache-control': 'no-store',
                },
              });
            },
          }),
        };
      },
    });

    return {
      module: defineModule({ name: 'HealthModule', global: isGlobal }),
      global: isGlobal,
      controllers: [HealthController],
      providers: [
        { provide: HEALTH_OPTIONS, useValue: options },
        {
          provide: HealthService,
          useFactory: () => new HealthService({
            timeoutMs: options.timeoutMs,
            exposeDetails: options.exposeDetails,
            indicators: options.indicators,
          }),
        },
      ],
      exports: [HealthService, HEALTH_OPTIONS],
    };
  },
};
