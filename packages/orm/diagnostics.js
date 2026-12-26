// @ts-check
import diagnosticsChannel from 'node:diagnostics_channel';

export const ORM_QUERY_CHANNEL = 'nulweld:orm:query';

const queryChannel = diagnosticsChannel.channel(ORM_QUERY_CHANNEL);

/**
 * Publishes an ORM query telemetry event to `node:diagnostics_channel` (`nulweld:orm:query`).
 * Zero allocation overhead when no subscribers are attached.
 *
 * @param {{
 *   sql: string,
 *   params: unknown[],
 *   durationMs: number,
 *   dialect: string,
 *   rowCount?: number,
 *   entity?: string,
 *   operation?: string,
 *   inTransaction?: boolean,
 *   error?: unknown,
 * }} event
 * @param {((event: any) => void) | boolean | undefined} [logger]
 */
export function publishQueryEvent(event, logger) {
  if (queryChannel.hasSubscribers) {
    queryChannel.publish(event);
  }
  if (typeof logger === 'function') {
    logger(event);
  } else if (logger === true) {
    const status = event.error ? 'ERR' : 'OK';
    console.debug(`[nulweld:orm] (${event.dialect}) ${status} ${event.durationMs.toFixed(2)}ms :: ${event.sql}`);
  }
}

/**
 * Subscribes a listener to the `nulweld:orm:query` diagnostics channel.
 * Returns an unsubscribe function.
 * @param {(message: any, name: string | symbol) => void} listener
 * @returns {() => void}
 */
export function subscribeOrmQueries(listener) {
  diagnosticsChannel.subscribe(ORM_QUERY_CHANNEL, listener);
  return () => {
    diagnosticsChannel.unsubscribe(ORM_QUERY_CHANNEL, listener);
  };
}
