const PRODUCTION_NODE_ENVS = new Set(['production', 'prod', 'staging', 'uat']);
const EXPLICIT_NON_PROD_NODE_ENVS = new Set(['development', 'test']);
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

/**
 * Normalize `NODE_ENV` by trimming whitespace and lowercasing.
 */
export function normalizeNodeEnv(env: Record<string, string | undefined> = process.env): string {
  return String(env.NODE_ENV ?? '').trim().toLowerCase();
}

/**
 * Return `true` when `host` is unset/empty (defaults to `127.0.0.1`) or an explicit loopback address.
 */
export function isLoopbackHost(host: string | undefined): boolean {
  const normalized = String(host ?? '').trim().toLowerCase();
  if (!normalized) return true;
  return LOOPBACK_HOSTS.has(normalized);
}

/**
 * Centralized fail-closed environment posture helper.
 *
 * Returns `true` (production posture) when:
 * - normalized `NODE_ENV` is `'production'`, `'prod'`, `'staging'`, or `'uat'`, OR
 * - `HOST` binds to a non-loopback interface (anything other than `127.0.0.1`, `localhost`, `::1`)
 *   without an explicit `NODE_ENV=development` or `NODE_ENV=test`.
 *
 * Keeps zero-config local development (`NODE_ENV` unset or `'development'`/`'test'` on loopback)
 * working out of the box while failing closed for misconfigured or exposed deployments.
 */
export function isProductionPosture(
  env: Record<string, string | undefined> = process.env,
  hostOverride?: string,
): boolean {
  const nodeEnv = normalizeNodeEnv(env);
  if (PRODUCTION_NODE_ENVS.has(nodeEnv)) {
    return true;
  }
  const host = hostOverride !== undefined ? hostOverride : env.HOST;
  if (!isLoopbackHost(host) && !EXPLICIT_NON_PROD_NODE_ENVS.has(nodeEnv)) {
    return true;
  }
  return false;
}

/**
 * Parse a comma-separated list (or string array) of HTTP(S) origins into deduplicated,
 * canonical lowercase `scheme://host[:port]` origin strings.
 */
export function parseOriginList(raw?: string | readonly string[] | null): string[] {
  if (!raw) return [];
  const entries = Array.isArray(raw) ? raw : String(raw).split(',');
  const out = new Set<string>();
  for (const entry of entries) {
    const trimmed = String(entry ?? '').trim();
    if (!trimmed) continue;
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        continue;
      }
      if (parsed.origin && parsed.origin !== 'null') {
        out.add(parsed.origin.toLowerCase());
      }
    } catch {
      // Ignore malformed origin entries
    }
  }
  return [...out];
}

/**
 * Derive matching HTTP(S) and WS(S) origins for CSP `connect-src` from explicit HTTP(S) origins.
 */
export function toConnectSrcOrigins(origins: readonly string[]): string[] {
  const out = new Set<string>();
  for (const origin of origins) {
    try {
      const parsed = new URL(origin);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') continue;
      out.add(parsed.origin.toLowerCase());
      const wsProto = parsed.protocol === 'https:' ? 'wss:' : 'ws:';
      out.add(`${wsProto}//${parsed.host.toLowerCase()}`);
    } catch {
      // Ignore malformed origin
    }
  }
  return [...out];
}
