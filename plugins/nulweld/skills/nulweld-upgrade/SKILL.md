---
name: nulweld-upgrade
description: >-
  Safely upgrade a consumer workspace to a newer Nulweld release: refreshes
  consumer AI context, checks .d.ts & boundary compatibility, verifies build
  and migrations, and reports any breaking API changes. Use when upgrading
  @nulweld/* packages.
---

# Nulweld Version Upgrade Runbook

1. **Snapshot Baseline:** Run `nulweld test`, `nulweld audit --json`, `nulweld lint --json`, and `nulweld db:status --json` before changing versions.
2. **Check Installed Docs:** Inspect updated API docs via MCP `nulweld_docs` (or `node_modules/@nulweld/*/AGENTS.md`) for changed decorators, lifecycle hooks, or CLI flags.
3. **Refresh Consumer AI Kit:** Run `nulweld ai sync` (or `nulweld ai init --force`) to update `AGENTS.md` and `.agents/` rules/skills to match the new Nulweld version.
4. **Verify Full Workspace:**
   - Run `nulweld reset` to clear `.nulweld/cache`.
   - Run `nulweld audit --json`, `nulweld lint --json`, `nulweld test`, and `nulweld run-many -t build`.
   - Check `nulweld db:generate upgrade_check` (or `nulweld db:status --json`) to confirm ORM schema snapshots remain aligned.
5. **Review Diff:** Run the `nulweld-app-reviewer` agent on the upgrade diff before committing.
