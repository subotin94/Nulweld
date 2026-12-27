---
trigger: model_decision
description: "Apply when designing or polishing Nulweld UI pages, documentation website (apps/demo), logos/visual assets, or CLI/logger terminal output."
---

# Nulweld Branding, Docs Portal & CLI UX Guidelines

## Brand Identity
- **Name:** `Nulweld` (`@nulweld/*` packages).
- **Primary Brand Color:** `#5BA3E6`.
- **Logo Aesthetic:** Clean, geometric, flat **N** emblem inspired by Resolve—**strictly no gradients**.
- **Themes:** Every UI page (`apps/demo/`, `apps/erp-web/`, `@nulweld/devtools`, `@nulweld/admin`) must look intentional and balanced in both Fluent Light (`.nc-theme-default`) and Dark (`.nc-theme-dark`) modes using `@nulweld/styles` tokens.

## Documentation & Demo Craft
- `apps/demo/` is the **official Nulweld framework website, interactive docs portal, 38-component Nulweld Components gallery, and playground**—never dummy placeholder scaffolding.
- Show idiomatic Nulweld code in examples: class components with `@Component`/`@Signal`/`@Computed`/`@Effect`, `class-validator` DTOs, `@Entity` ORM models, and NestJS-style controllers—never React `use*` hooks or stale APIs.

## CLI & Logger Craft
- Reuse `packages/cli/lib/terminal.mjs` (`GLYPHS`, `createStyler`, `formatCard`, `supportsColor`) and `packages/server/logger.js` for consistent, minimal-luxe terminal output.
- Respect `NO_COLOR`, non-TTY streams, and structured JSON log formatting; never break ANSI width alignment or leak unredacted secrets in logs.
