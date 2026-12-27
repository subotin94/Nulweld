---
name: nulweld-feature
description: >-
  End-to-end design and implementation workflow for new Nulweld features or
  architectural additions: clarifies ambiguities, checks workspace/runtime
  boundaries, implements with class/decorator ergonomics and .d.ts parity,
  adds tests, and runs a diff self-review before finishing. Use when building a
  new framework capability, CLI command, workspace feature, or full-stack app
  module.
---

# Nulweld Feature Sprint Workflow

Execute new Nulweld features end-to-end with high craft and zero regressions.

## Step 1: Align on Design & Boundaries
- If design tradeoffs are still open, clarify them upfront (or follow `/grill-me` if invoked) before editing code.
- Check `nulweld.json` boundary rules before placing new modules:
  - Browser-only (`runtime:browser`): never import `node:*` or `runtime:node` packages.
  - Shared contracts/DTOs (`runtime:isomorphic`, e.g., `libs/*`, `packages/schema/`): zero `node:*`, zero browser DOM globals.
  - Node backend/CLI (`runtime:node`): may use `node:*` built-ins; keep sibling `@nulweld/*` imports relative inside `packages/`.
- Confirm the public API follows Nulweld's philosophy:
  - Zero external dependencies and zero `node_modules`.
  - Class + decorator-first ergonomics (`@Component`, `@Signal`, `@Computed`, `@Effect`, `@Entity`, `@Controller`, `class-validator`) alongside clean primitives—never React-style `use*` prefixes.
  - Apps use `.tsx` + `.scss` with `@nulweld/styles` `var(--...)` tokens.

## Step 2: Implement Completely
1. Update runtime code and matching `packages/*/*.d.ts` declarations together.
2. If adding a new subpath export or cross-package import inside `packages/`, update `package.json` `exports` / `peerDependencies` and verify `scripts/pack-packages.mjs` rewrites it cleanly.
3. For browser-facing or SSR features, verify both SPA and SSR (`WebAppModule`) behavior, Light and Dark theme parity, and CSP compatibility.
4. For CLI/terminal features, reuse `packages/cli/lib/terminal.mjs` and `packages/server/logger.js`.

## Step 3: Test & Self-Audit Before Handing Back
1. Add unit and integration tests under `tests/<subsystem>/` (or collocated `*.test.ts`), covering edge cases and failure paths.
2. Run:
   - `npm test`
   - `npm run audit`
   - `npm run lint`
   - `node .agents/skills/nulweld-review/scripts/check-dts.mjs`
3. If public CLI flags, exports, or architecture changed, update `AGENTS.md`, package `AGENTS.md`, `README.md`, and relevant `docs/*.md` / `apps/demo/` docs (or run the `nulweld-docs-sync` checklist).
4. For non-trivial changes, run the affected read-only `review-*` agent(s) on your `git diff` to catch security or edge-case issues before concluding.
