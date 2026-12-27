# Nulweld Antigravity Plugin

Official AI coding agent plugin for developers building applications with **Nulweld**.

## What It Provides

- **MCP Server (`nulweld-mcp`)**: Connects automatically to `nulweld mcp` (zero external dependencies) for offline version-locked `@nulweld/*` API docs, all 30 `@nulweld/ui` components + 775 Fluent design tokens, workspace project graph, structured audit diagnostics, and live loopback `/__devtools` introspection.
- **Rules (`rules/AGENTS.md`)**: Concise Nulweld idioms and anti-hallucination guardrails (Signals/decorators, no React `use*`, `@nulweld/styles` tokens, runtime boundaries).
- **Agents (`agents/`)**:
  - `nulweld-app-reviewer` — read-only security, RBAC, ORM, SSR, and token auditor.
  - `nulweld-architect` — read-only workspace and full-stack feature designer.
- **Skills (`skills/`)**:
  - `nulweld-new-feature` — full-stack vertical slice workflow (`nulweld g resource` -> migration -> UI -> tests).
  - `nulweld-db-migration` — safe `@nulweld/orm` schema evolution workflow.
  - `nulweld-ui-page` — Fluent Light/Dark `.tsx`/`.scss` page workflow.
  - `nulweld-debug` — structured JSON + live `/__devtools` debugging runbook.
  - `nulweld-upgrade` — safe Nulweld version upgrade workflow.

## Installation

Copy or install `plugins/nulweld/` into your Antigravity plugins directory (`~/.gemini/config/plugins/nulweld/`), or scaffold per-workspace agent files directly with:

```bash
nulweld ai init
```
