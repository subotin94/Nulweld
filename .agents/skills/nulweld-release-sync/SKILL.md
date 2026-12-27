---
name: nulweld-release-sync
description: >-
  Run Nulweld's full pre-push and package-staging verification gate (audit,
  lint, tests, build:all, standalone npm pack verification, git EOL check),
  create a clean conventional commit, and push to Azure DevOps (and GitHub
  mirror if configured). Use when the user asks to push, release, verify
  packages for npm, or sync remotes.
---

# Nulweld Release, Pack Verification & Push Runbook

## Step 1: Run Full Pre-Push Verification Gate
Execute and confirm all 5 checks pass with 0 failures:
1. `npm run audit` — 0 external deps, 0 `node_modules`, 0 lockfiles, 0 boundary violations.
2. `npm run lint` — all workspace project boundary checks pass.
3. `npm test` — 100% pass, 0 skipped, 0 leftover temp files.
4. `node .agents/skills/nulweld-review/scripts/check-dts.mjs` — declaration export & collision check passes.
5. `node .agents/skills/nulweld-release-sync/scripts/verify-pack.mjs` — stages all 12 `@nulweld/*` packages into an isolated temp directory via `scripts/pack-packages.mjs` and asserts zero unrewritten `../` imports, zero escaping `new URL('../...', import.meta.url)`, and valid `peerDependencies`.
6. Optional for app/CLI releases: `npm run build:all`.

## Step 2: Check Git Hygiene & Line Endings
- Run `git status -s` and `git diff --check`.
- Confirm no untracked temp folders (`.verify-*`, `dist/`, `.nulweld/`, `.sqlite` databases, `.env`) are staged.
- Confirm `.gitattributes` LF rules are respected.

## Step 3: Commit & Sync Remotes
1. Stage intended changes cleanly and commit using Conventional Commits (`feat(...)`, `fix(...)`, `refactor(...)`, `chore(...)`, `docs(...)`).
2. Check configured remotes with `git remote -v`:
   - Push to `origin` (Azure DevOps: `https://renie-tech@dev.azure.com/renie-tech/Nulweld/_git/Nulweld`).
   - If a `github` remote or dual push URL is configured, confirm both remotes are synced (or report remote status clearly to the user).
3. Never force-push `main` without explicit user instruction.
