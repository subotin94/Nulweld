---
trigger: glob
globs: "**/packages/**/*.d.ts, **/packages/*/package.json, **/scripts/pack-packages.mjs, **/nulweld.json"
description: "Zero-dependency manifest guarantees, TypeScript .d.ts signature parity, and standalone npm package staging rules."
---

# Nulweld Declarations, Manifests & Packaging Rules

## 1. Zero-Dependency Manifest Invariants
- Root `package.json` and every `packages/*/package.json` must keep:
  - `"dependencies": {}` and `"devDependencies": {}`
  - `"engines": { "node": ">=24.0.0" }`
  - Zero lifecycle install scripts (`preinstall`, `install`, `postinstall`, `preprepare`, `prepare`, `postprepare`, `prepublish`)
  - `"peerDependencies"` restricted exclusively to `@nulweld/*` packages
- Never add external CDN URLs (`https://esm.sh/...`, etc.) to `nulweld.json` `imports` or `scopes`.

## 2. `.d.ts` Signature & Compile Parity
- Whenever you add, rename, or change a runtime function, class constructor, option bag, or re-export in `packages/*/*.js` / `*.mjs`, update the matching `packages/*/*.d.ts` in the **same edit**.
- Export-name parity is not enough—verify **exact parameter order**, optionality, return types, option property names (e.g., `cleanupIntervalMs`, not `pruneIntervalMs`), and constructor signatures.
- Guard against TypeScript declaration errors:
  - Do not declare both `export interface Foo` and `export { Foo } from './...'` in the same file (`TS2484` duplicate export conflict).
  - Do not pass an unconstrained generic `P` into a constrained helper type `Helper<P extends Record<string, any>>` (`TS2344`).
  - Include explicit `undefined` overloads where callers rely on optional defaults under `strictNullChecks`.

## 3. Intra-Repo Relative Imports vs. Published `@nulweld/*` Packages
- Inside `packages/`, sibling packages must import each other via relative paths (`../core/index.js`, `../orm/index.js`, `../server/index.js`) so the monorepo runs directly with zero `node_modules`.
- Because `packages/core/` publishes as **`@nulweld/web`** (not `@nulweld/core`), any new cross-package relative import, subpath import, or `new URL('../...', import.meta.url)` reference must:
  1. Be exposed in the target package's `package.json` `"exports"` map and listed in the consumer's `"peerDependencies"` (or `peerDependenciesMeta` when optional).
  2. Have a bare-specifier `import.meta.resolve('@nulweld/...')` fallback where loaded dynamically at runtime (e.g., `packages/server/register.mjs`, CLI loaders).
  3. Be cleanly rewritten by `scripts/pack-packages.mjs` with zero escaping `../` paths left in staged output.
- Always guard destructive `--out` cleanup in packaging scripts with `assertSafeOutDir()` so live `packages/` or repo roots can never be deleted.
