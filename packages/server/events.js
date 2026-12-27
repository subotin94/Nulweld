// @ts-check
/**
 * Typed in-process `EventBus` preserving `AsyncLocalStorage` (`RequestContext`)
 * across both synchronous `emit()` and asynchronous `emitAsync()` listeners.
 * Zero external dependencies.
 */

import { AsyncResource } from 'node:async_hooks';
import { requestContextStorage } from './di.js';

/**
 * AsyncLocalStorage-preserving typed in-process EventBus.
 */
export class EventBus {
  /**
   * @param {{ onError?: (err: unknown, event: string | symbol, payload: any) => void }} [options]
   */
  constructor(options = {}) {
    /** @type {Map<string | symbol, Set<{ handler: Function, once: boolean }>>} */
    this._listeners = new Map();
    /** @type {((err: unknown, event: string | symbol, payload: any) => void) | null} */
    this._onError = typeof options?.onError === 'function' ? options.onError : null;
  }

  /**
   * Register or replace the fire-and-forget error handler invoked when an `emit()` listener fails.
   * @param {((err: unknown, event: string | symbol, payload: any) => void) | null} handler
   */
  setErrorHandler(handler) {
    this._onError = typeof handler === 'function' ? handler : null;
  }

  /**
   * Subscribe to an event name. Returns an unsubscribe function.
   * @template T
   * @param {string | symbol} event
   * @param {(payload: T) => any} handler
   * @returns {() => void}
   */
  on(event, handler) {
    if (typeof handler !== 'function') {
      throw new TypeError('EventBus.on(event, handler) requires a listener function.');
    }
    let set = this._listeners.get(event);
    if (!set) {
      set = new Set();
      this._listeners.set(event, set);
    }
    const entry = { handler, once: false };
    set.add(entry);
    return () => {
      set.delete(entry);
      if (set.size === 0 && this._listeners.get(event) === set) {
        this._listeners.delete(event);
      }
    };
  }

  /**
   * Subscribe for a single occurrence of an event. Returns an unsubscribe function.
   * @template T
   * @param {string | symbol} event
   * @param {(payload: T) => any} handler
   * @returns {() => void}
   */
  once(event, handler) {
    if (typeof handler !== 'function') {
      throw new TypeError('EventBus.once(event, handler) requires a listener function.');
    }
    let set = this._listeners.get(event);
    if (!set) {
      set = new Set();
      this._listeners.set(event, set);
    }
    const entry = { handler, once: true };
    set.add(entry);
    return () => {
      set.delete(entry);
      if (set.size === 0 && this._listeners.get(event) === set) {
        this._listeners.delete(event);
      }
    };
  }

  /**
   * Remove a specific listener or all listeners for an event.
   * @param {string | symbol} event
   * @param {Function} [handler]
   */
  off(event, handler) {
    const set = this._listeners.get(event);
    if (!set) return;
    if (!handler) {
      this._listeners.delete(event);
      return;
    }
    for (const entry of set) {
      if (entry.handler === handler) {
        set.delete(entry);
      }
    }
    if (set.size === 0 && this._listeners.get(event) === set) {
      this._listeners.delete(event);
    }
  }

  /**
   * Emit an event, preserving the caller's `AsyncLocalStorage` context (`RequestContext`,
   * ambient transactions, `requestId`) across all listeners — including async listeners.
   * @template T
   * @param {string | symbol} event
   * @param {T} payload
   * @param {{ onError?: (err: unknown, event: string | symbol, payload: T) => void }} [opts]
   * @returns {boolean} true if any listeners were invoked
   */
  emit(event, payload, opts = undefined) {
    const set = this._listeners.get(event);
    if (!set || set.size === 0) return false;

    const snapshotStore = requestContextStorage.getStore();
    const bindAsync = AsyncResource.bind;
    const entries = [...set];
    const errorHandler = typeof opts?.onError === 'function' ? opts.onError : this._onError;

    for (const entry of entries) {
      if (entry.once) {
        set.delete(entry);
        if (set.size === 0 && this._listeners.get(event) === set) {
          this._listeners.delete(event);
        }
      }
      const invoke = bindAsync(() => {
        if (snapshotStore !== undefined) {
          return requestContextStorage.run(snapshotStore, () => entry.handler(payload));
        }
        return entry.handler(payload);
      }, 'nulweld:event-bus');

      Promise.resolve()
        .then(() => invoke())
        .catch((err) => {
          if (typeof errorHandler === 'function') {
            try {
              errorHandler(err, event, payload);
            } catch {
              // Never allow error reporter to cause an unhandled rejection
            }
          }
        });
    }
    return true;
  }

  /**
   * Emit an event and await all listeners (preserving `AsyncLocalStorage` context).
   * @template T
   * @param {string | symbol} event
   * @param {T} payload
   * @returns {Promise<any[]>}
   */
  async emitAsync(event, payload) {
    const set = this._listeners.get(event);
    if (!set || set.size === 0) return [];

    const snapshotStore = requestContextStorage.getStore();
    const entries = [...set];
    const results = [];

    for (const entry of entries) {
      if (entry.once) {
        set.delete(entry);
        if (set.size === 0 && this._listeners.get(event) === set) {
          this._listeners.delete(event);
        }
      }
      const res = snapshotStore !== undefined
        ? await requestContextStorage.run(snapshotStore, () => entry.handler(payload))
        : await entry.handler(payload);
      results.push(res);
    }
    return results;
  }

  /**
   * Count active listeners for an event.
   * @param {string | symbol} event
   * @returns {number}
   */
  listenerCount(event) {
    return this._listeners.get(event)?.size || 0;
  }

  /** Remove all listeners. */
  clear() {
    this._listeners.clear();
  }
}
