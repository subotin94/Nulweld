const EXPLICIT_NON_PROD_NODE_ENVS = new Set(['development', 'dev', 'test', 'testing', 'local']);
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
 * Returns `false` (development posture) only when:
 * - normalized `NODE_ENV` is explicitly `'development'`, `'dev'`, `'test'`, `'testing'` or `'local'`, OR
 * - `NODE_ENV` is unset under the Node test runner (`NODE_TEST_CONTEXT`).
 *
 * Everything else is production posture: `production`, `staging`, `uat`, unknown values, typos and an
 * unset `NODE_ENV`, whatever interface `HOST` binds to. A deployment behind a same-host reverse proxy
 * (`HOST=127.0.0.1`, `NODE_ENV` forgotten) therefore never runs demo login, seeding, DevTools or
 * `synchronize`. `nulweld dev` sets `NODE_ENV=development` for the backend it starts.
 */
export function isProductionPosture(
  env: Record<string, string | undefined> = process.env,
  _hostOverride?: string,
): boolean {
  const nodeEnv = normalizeNodeEnv(env);
  if (EXPLICIT_NON_PROD_NODE_ENVS.has(nodeEnv)) {
    return false;
  }
  if (nodeEnv === '' && env.NODE_TEST_CONTEXT) {
    return false;
  }
  return true;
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
