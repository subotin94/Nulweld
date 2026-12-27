---
name: nulweld-fix-review
description: >-
  Fix all verified findings from a Nulweld code review using direct parallel
  subsystem-fixer subagents with strict non-overlapping file ownership (never
  /swarm unless explicitly requested), repro-first regression tests, and full
  verification gates. Use when the user says "fix it all", "fix all", or asks
  to resolve review findings.
---

# Nulweld Parallel Review Fixer (No-Swarm)

Resolve every verified finding from the active review cleanly and autonomously using **direct parallel `subsystem-fixer` subagents**—do **not** use `/swarm` unless the user explicitly asks for `/swarm`.

## Step 1: Partition Findings Into Disjoint Ownership Buckets
Group all findings into non-overlapping file fences so parallel subagents never race on the same file:

| Bucket | Role Name | Owned Files Only |
| --- | --- | --- |
| `core` | `Core Runtime Fixer` | `packages/core/*`, `packages/router/*`, `packages/i18n/*`, `packages/http/*`, `tests/core/*`, `tests/plugins/*` |
| `data` | `Schema & ORM Fixer` | `packages/schema/*`, `packages/orm/*`, `tests/schema/*`, `tests/orm/*` |
| `server` | `Server Framework Fixer` | `packages/server/*`, `tests/server/*` |
| `cli` | `CLI & Packaging Fixer` | `packages/cli/*`, `scripts/pack-packages.mjs`, `tests/cli/*` |
| `admin-devtools` | `Admin & DevTools Fixer` | `packages/admin/*`, `packages/devtools/*`, `tests/admin/*`, `tests/devtools/*` |
| `ui-apps` | `UI & Apps Fixer` | `packages/components/*`, `packages/styles/*`, `apps/*`, `libs/*`, `tests/ui/*`, `tests/fullstack/*` |

- Spawn subagents **only** for buckets that have findings.
- If a fix has a cross-bucket dependency (for example, a new `packages/server` API consumed by `apps/erp-api` or `packages/cli`), run the provider bucket in **Wave 1** and the consumer bucket in **Wave 2** (or finish the cross-bucket glue yourself once Wave 1 completes).

## Step 2: Invoke Parallel `subsystem-fixer` Subagents
For each active bucket, call `invoke_subagent` with `TypeName: "subsystem-fixer"` and include:
1. The exact `OWNED FILES ONLY` fence.
2. Every finding ID, `file:line`, root cause, and expected fix for that bucket.
3. Explicit requirement to update matching `.d.ts` files, write repro-first `node:test` regression tests, and run the bucket's scoped `node --test` suite.

## Step 3: Resolve Any Cross-Bucket Follow-Ups & Run Full Verification Gate
Once all `subsystem-fixer` subagents report back:
1. Apply any small cross-subsystem follow-ups reported by workers.
2. Run the full repository verification gate in one sequence:
   - `npm test`
   - `npm run audit`
   - `npm run lint`
   - `node .agents/skills/nulweld-review/scripts/check-dts.mjs`
   - `node .agents/skills/nulweld-release-sync/scripts/verify-pack.mjs` (whenever `packages/` or `scripts/pack-packages.mjs` changed)
3. Verify `git status` has no leftover `.verify-*` temp directories or unintended artifacts.
4. Report a concise summary grouped by severity/subsystem with final test, audit, and lint counts.
