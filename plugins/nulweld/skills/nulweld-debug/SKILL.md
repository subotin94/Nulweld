---
name: nulweld-debug
description: >-
  Diagnose build, module boundary, DI, ORM, SSR hydration, or API errors in a
  Nulweld app using structured JSON CLI diagnostics and live /__devtools
  introspection. Use when troubleshooting Nulweld errors.
---

# Nulweld App Diagnostics

1. Run `nulweld audit --json` and `nulweld lint --json` (or MCP `nulweld_audit`) to surface unmapped imports, boundary violations, hardcoded colors, and exact remediation hints.
2. Inspect project topology with `nulweld graph --format json` (or MCP `nulweld_workspace_graph`).
3. If the backend dev server is running, inspect live routes, validation schemas, ORM entity graphs, and DI wiring via MCP `nulweld_live_introspect` (`GET http://127.0.0.1:3000/__devtools/api/manifest.json`).
4. Check pending migrations via `nulweld db:status --json`.
5. Reproduce in a focused `node --test <file>` test, fix the root cause, and re-verify with `nulweld test` and `nulweld audit --json`.
