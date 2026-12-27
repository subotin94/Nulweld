# Nulweld Cross-Cutting Security & Edge-Case Checklist

High-signal failure modes observed across prior Nulweld reviews. Check these whenever reviewing diffs or full subsystems.

## 1. Parser & Encoding Differentials
- **SSR foreign content (`packages/core/ssr.js`):** `<svg>` (`foreignobject`, `desc`, `title`) vs `<math>` (`mi`, `mo`, `mn`, `ms`, `mtext`, and `annotation-xml` ONLY with `encoding="text/html"` or `"application/xhtml+xml"`). Never emit unescaped `<style>`/`<script>` inside foreign content.
- **Path / middleware / static symmetry:** Middleware `path`/`exclude`, `WebAppModule` `prefix`/`exclude`, `StaticAssetsModule`, and dev-server static lookups must match decoded + normalized pathnames (`/%61dmin`, `//index.html`, `/INDEX.HTML`, Windows `::$DATA`, `:` drive letters). Exact `'/'` must never match `'/*'`.
- **HTML & JS lexing (`packages/cli/`):** Use `scanHtmlTags` / `tokenizeJS` instead of regexes—watch for `</script >`, `</head>` inside comments, `\xHH`/`\uHHHH` string escapes, `createRequire` aliases, and dynamic `import(ident)`.
- **URL & CSS injection (`core`, `http`, `router`):** Coerce once via `String(val)`; reject C0 controls (`\t`, `\r`, `\n`), protocol-relative `//` & `/\`, non-raster `data:`, `srcdoc`, and CSS `url(`/`image-set(`/`image(`/`src(`.

## 2. Node Process Crash Vectors
- Missing `socket.on('error', ...)` on HTTP `'upgrade'` sockets before pre-101 writes or async guards (`http-adapter.js`, `realtime.js`).
- Missing `'sessionError'` / stream `'error'` listeners on HTTP/2 (`http2-adapter.js`) or detached `'error'` listeners during PG/MySQL connect/TLS handoff (`drivers/`).
- Calling `socket.destroy(err)` after detaching error handlers, or `Promise.resolve(syncFn())` before `.catch()` attaches.
- Uncaught sync throw wedging `scheduler.js` `job.running === true`.

## 3. Multi-Tenant & Auth/RBAC Fail-Open Traps
- Case-sensitive `NODE_ENV === 'production'` instead of normalized lowercase comparison.
- Invalid `action.permission` / page `permission` falling back to `canEdit` / allow instead of throwing.
- `route.*(..., { public: false })` dropped instead of overriding a public controller; subclass decorators clobbering inherited `@UseGuards`/`@RequireRoles`; overload signatures dropping decorators.
- Unparenthesized `JOIN ON` / `WHERE` clauses allowing `OR` to escape tenant or soft-delete scopes; fail-closed scopes failing open on arrays, `and()`/`or()`, `{}`, or `FilterOperator`; `upsert()` overwriting another tenant's or soft-deleted rows; `withoutScopes` dropped in internal `Repository` paths.

## 4. Wire Protocols, SSRF & DoS
- MySQL/Postgres STARTTLS pre-TLS buffered bytes (CVE-2011-0411 class); cleartext PG cancel keys under TLS; NUL byte (`\0`) injection in `cstring()` / handshake fields; MySQL `SERVER_MORE_RESULTS_EXISTS` desync + unvalidated `seqId`.
- HTTPS vendoring (`vendor.mjs`) SSRF / DNS rebinding without per-hop DNS validation + IP pinning.
- Cross-origin `Authorization`/`Cookie` header leaks in `@nulweld/http` (including `Headers` objects and `onRequest` interceptors).
- Dev-server WebSocket upgrade smuggling (forwarding `Content-Length`/`Transfer-Encoding` or piping before upstream `101`).
- Exponential DAG expansion in `devtools/introspect.js` `sanitizeForJson()`; ReDoS in `URLPatternCompat`, `assertSafeNativeType`, and `i18n`.

## 5. Build, Packaging & `.d.ts` Hygiene
- Public `dist/` leaking `.env`, `.pem`, `.key`, `.sqlite`, `*.test.*`, or `dist/server/*` under `WebAppModule`.
- CSP `script-src 'self'` breaking `<script type="importmap">` or inline SSR hydration state.
- `scripts/pack-packages.mjs` leaving `../core/index.js` or `new URL('../...', import.meta.url)` unrewritten, or deleting unsafe `--out` targets.
- `.d.ts` parameter order / option name drift, `TS2484` duplicate exports, `TS2344` generic constraint errors.
