---
name: nulweld-docs-sync
description: >-
  Audit and synchronize Nulweld documentation, AGENTS.md navigation maps,
  README files, CLI scaffold templates (init.mjs), and apps/demo docs pages
  against the actual runtime source code so flags, counts, ports, and examples
  never drift. Use when docs feel stale or after major CLI/API refactors.
---

# Nulweld Documentation & Scaffold Sync

Eliminate drift between runtime code and documentation across the monorepo.

## Step 1: Collect Ground Truth From Source
Inspect the real source of truth directly:
1. **CLI commands & flags:** `packages/cli/nulweld.mjs` and `packages/cli/lib/{init,dev-server,builder,runner,generate,db,audit}.mjs`.
2. **Packages & exports:** all `packages/*/package.json` (`name`, `exports`, `bin`, `peerDependencies`) and `packages/*/index.d.ts`.
3. **UI component count & names:** `packages/components/index.js` and `packages/components/components/`.
4. **Workspace layout & scripts:** `package.json`, `nulweld.json`, `apps/*/project.json`, `libs/*/project.json`.
5. **Realtime / Auth endpoints:** `apps/erp-api/` (`?ticket=` vs `?token=`, ports, default flags).

## Step 2: Diff Against Every Documentation Surface
Check and fix mismatches in:
- Root `README.md` and `AGENTS.md`
- `docs/*.md` (especially `GETTING_STARTED.md`, `CLI_AND_DEPLOYMENT.md`, architecture/API guides)
- `packages/*/README.md` and `packages/*/AGENTS.md`
- `packages/cli/lib/init.mjs` (generated project READMEs, flags, and starter templates)
- `apps/demo/` documentation pages and code snippets (verify idiomatic `@Component`/`@Signal` syntax, zero `use*` prefixes, accurate import paths)

## Step 3: Verify Consistency
- Check that no doc claims outdated defaults (e.g., `--decorators` default `'auto'`, single-port `dist/client/` + `dist/server/` layout, exact component counts).
- Run `npm run audit` and `node --test tests/cli/init.test.mjs tests/ui/demo-smoke.test.mjs` to ensure scaffold templates and demo pages stay green.
