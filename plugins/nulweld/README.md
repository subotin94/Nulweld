# Nulweld Multi-Agent Plugin (`plugins/nulweld/`)

[Website & Docs](https://nulweld.dev/docs/ai-mcp-workflows) · [npm (`nulweld`)](https://www.npmjs.com/package/nulweld) · [GitHub Repository](https://github.com/subotin94/Nulweld) · [Issues](https://github.com/subotin94/Nulweld/issues)

Official cross-agent plugin & workflow bundle for developers building applications with **Nulweld**.

Works seamlessly across **Antigravity**, **Claude Code**, **Cursor**, **VS Code / GitHub Copilot**, and **OpenAI Codex**—sharing one single set of skills, specialist agents, rules, and the built-in zero-dependency `nulweld mcp` server.

## What It Provides

- **MCP Server (`nulweld mcp`)**: Zero-dependency stdio JSON-RPC 2.0 server for offline version-locked `@nulweld/*` API docs, all **38 Nulweld Components (`Nc*`)** from `@nulweld/components` + 775 Fluent design tokens, workspace project graph, structured audit diagnostics, and live loopback `/__devtools` introspection.
- **Rules (`rules/AGENTS.md`)**: Concise Nulweld idioms and anti-hallucination guardrails (Signals/decorators, no React `use*`, `@nulweld/styles` tokens, runtime boundaries).
- **Specialist Agents (`agents/`)**:
  - `nulweld-app-reviewer` — read-only security, RBAC, ORM, SSR, and token auditor.
  - `nulweld-architect` — read-only workspace and full-stack feature designer.
- **Workflow Skills (`skills/`)**:
  - `nulweld-new-feature` — full-stack vertical slice workflow (`nulweld g resource` -> migration -> UI -> tests).
  - `nulweld-db-migration` — safe `@nulweld/orm` schema evolution workflow.
  - `nulweld-ui-page` — Fluent Light/Dark `.tsx`/`.scss` page workflow (38 Nulweld Components (`Nc*`)).
  - `nulweld-debug` — structured JSON + live `/__devtools` debugging runbook.
  - `nulweld-upgrade` — safe Nulweld version upgrade workflow.

## Installation by Agent

### 1. Per-Workspace Multi-Agent Setup (Recommended — Works in Every Agent)

Every `nulweld init` workspace scaffolds native configs for **all major coding agents** automatically (or run `nulweld ai init` in an existing project):

```bash
# Scaffold all agent configs (AGENTS.md + .agents/ + CLAUDE.md + .cursor/ + .github/copilot-instructions.md + .vscode/mcp.json + .mcp.json)
nulweld ai init

# Or target specific coding agents only
nulweld ai init --agents claude,cursor
nulweld ai init --agents copilot,universal
```

### 2. Antigravity

Uses `plugin.json` + `mcp_config.json` + `rules/AGENTS.md` + `agents/` + `skills/`. Copy or link `plugins/nulweld/` into your Antigravity plugins directory (`~/.gemini/config/plugins/nulweld/`).

### 3. Claude Code

Uses `.claude-plugin/plugin.json` + `.mcp.json` + `agents/` + `skills/`. Load the bundle directly from the plugin directory:

```bash
claude --plugin-dir ./plugins/nulweld
```

Or run `nulweld ai init --agents claude,universal` inside your workspace to scaffold `CLAUDE.md` (`@AGENTS.md`) and `.mcp.json`.

### 4. Cursor

Run `nulweld ai init --agents cursor,universal` inside your workspace to scaffold `.cursor/rules/nulweld.mdc` (`alwaysApply: true`), `.cursor/mcp.json`, and `AGENTS.md`.

### 5. VS Code / GitHub Copilot

Run `nulweld ai init --agents copilot,universal` inside your workspace to scaffold `.github/copilot-instructions.md`, `.vscode/mcp.json` (`servers.nulweld` stdio), and `AGENTS.md`.

### 6. OpenAI Codex & Open-Standard Agents

Codex reads `AGENTS.md`, `.agents/skills/*/SKILL.md`, and `.mcp.json` natively after `nulweld ai init`.
