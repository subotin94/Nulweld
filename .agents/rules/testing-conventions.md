---
trigger: glob
globs: "**/tests/**/*.mjs, **/*.test.ts, **/*.test.tsx, **/*.spec.ts, **/*.spec.tsx"
description: "Zero-dependency node:test conventions, adversarial regression testing, and Windows-safe resource cleanup."
---

# Nulweld Testing Rules

1. **Zero external test runners**: Use Node's built-in `node:test` and `node:assert/strict` (or Nulweld's test runner via `npm test`). Never add Jest, Vitest, Playwright, or other npm packages.
2. **Repro-first regression tests**: For every bug or security fix, write a test that reproduces the exact failure/exploit first—verify it fails before the fix and passes after.
3. **Test adversarial and non-happy-path behavior**, not just mock-only happy paths:
   - Encoded paths (`/%61dmin`, `//index.html`), Windows `::$DATA`, symlink escapes.
   - Unexpected socket disconnects (`ECONNRESET` during upgrade/connect/TLS), sync throws inside async pipelines, abort signals mid-stream.
   - Multi-tenant isolation (`JOIN` with `OR`, `upsert` conflicts, `withoutScopes` / `unscoped`), cyclic graphs, prototype-pollution payloads (`JSON.parse('{"__proto__":{"polluted":true}}')`).
   - Real `.d.ts` signature/shape regressions and staged `pack-packages.mjs` output.
4. **Deterministic cleanup**: Always close HTTP/WS servers, destroy sockets, clear timers, close SQLite handles, and remove temp directories (`fs.rmSync(..., { recursive: true, force: true })`) inside `try/finally` or `t.after(...)` so tests never hang or leave `.verify-*` debris on disk.
5. **Windows + POSIX portability**: Avoid assuming POSIX-only paths or shell binaries; normalize separators with POSIX helpers when asserting relative paths or URLs, and handle Windows case-insensitive paths cleanly.
6. **Node compatibility**: While `engines.node` targets `>=24.0.0`, keep test utilities compatible with the local Node runtime (avoid unnecessary Node-24-only syntax in `.mjs` test helpers when standard ESM works identically).
