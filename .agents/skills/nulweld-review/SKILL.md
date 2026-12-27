---
name: nulweld-review
description: >-
  Orchestrate a rigorous, zero-false-positive code review of uncommitted diffs
  or the entire Nulweld repository using the 6 subsystem review agents,
  baseline checks, .d.ts verification, and adversarial finding verification.
  Use when the user asks to review changes, review recent work, or code review
  everything.
---

# Nulweld Code Review Orchestrator

Run a structured, verified code review without modifying any source files.

## Step 1: Determine Scope & Baseline Health
1. Inspect `git status -s` and `git diff --stat` to determine whether the user wants:
   - **Diff review** ("code review our changes", "review what we did"): target only the subsystems touched in uncommitted/recent commits, plus cross-cutting interactions.
   - **Full-repo review** ("code review everything", "detailed review of what we built"): fan out all 6 subsystem reviewers.
2. Run baseline checks in parallel with dispatching reviewers:
   - `npm run audit`
   - `npm run lint`
   - `npm test`
   - `node .agents/skills/nulweld-review/scripts/check-dts.mjs`

## Step 2: Dispatch Subsystem Reviewers in Parallel
Invoke the matching read-only agents via `invoke_subagent` (never edit files during review):
- `review-core` — `packages/core/`, `packages/router/`, `packages/i18n/`, `packages/http/`
- `review-data` — `packages/schema/`, `packages/orm/`
- `review-server` — `packages/server/`
- `review-cli` — `packages/cli/`, `scripts/pack-packages.mjs`
- `review-admin-devtools` — `packages/admin/`, `packages/devtools/`
- `review-ui-apps` — `packages/components/`, `packages/styles/`, `apps/*`, `libs/*`

Pass each reviewer the exact file scope (diff files vs. full subsystem) and point to [references/security-checklist.md](./references/security-checklist.md) for cross-cutting exploit patterns.

## Step 3: Independently Verify Every Critical & High Candidate
Before writing the final report, invoke `finding-verifier` (or split across 2 parallel `finding-verifier` instances if >15 candidates) with every candidate Critical and High finding.
- Drop any `FALSE_POSITIVE`.
- Apply any `ADJUSTED` severity changes.
- Record live repro evidence and cross-cutting chains.

## Step 4: Produce Actionable Report Artifact
Write a structured `code_review.md` artifact containing:
1. **Baseline Health table** (`audit`, `lint`, `test`, `.d.ts` check, git EOL hygiene).
2. **Severity summary** (Critical / High / Medium / Low counts) and any **cross-cutting interactions**.
3. **Verified findings** grouped by severity and tagged with their **ownership bucket** (`core`, `data`, `server`, `cli`, `admin-devtools`, `ui-apps`) so a follow-up `"fix it all"` maps cleanly to disjoint parallel `subsystem-fixer` subagents.
4. Exact clickable `file://` links with line numbers, root cause, repro/exploit scenario, and minimal fix for every Critical/High finding.
