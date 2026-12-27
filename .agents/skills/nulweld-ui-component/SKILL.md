---
name: nulweld-ui-component
description: >-
  Add, upgrade, or fix a component in @nulweld/components (packages/components) with matching
  @nulweld/styles tokens, accessibility, SSR-safe deterministic IDs, .d.ts
  declarations, apps/demo showcase entry, and tests/ui coverage. Use when
  creating or modifying UI components or Nulweld Components styles.
---

# Nulweld UI Component Runbook

Follow this exact sequence when adding or modifying components in `packages/components/`.

## Step 1: Verify Styling in `@nulweld/styles`
1. Check `packages/styles/` for the Nulweld Components stylesheet and tokens (`packages/styles/tokens.css`, `packages/styles/components/nc-*.css`, `packages/styles/nulweld-styles.css`).
2. If syncing updated stylesheets, use `npm run sync:styles` (`packages/styles/sync-styles.mjs`)—never hand-copy hardcoded hex colors or ad-hoc inline styles into `packages/components/`.
3. Verify the component looks clean in both `.nc-theme-default` (Light) and `.nc-theme-dark` (Dark).

## Step 2: Implement the Component (`packages/components/components/<name>.js`)
- Import sibling core primitives via relative path (`../../core/index.js`), never `node:*` built-ins.
- Generate deterministic SSR-safe element IDs via `createId()` (never `Math.random()`).
- Support both controlled and uncontrolled usage cleanly without overwriting active user keystrokes (e.g., autocomplete/select/datepicker).
- Wire form controls into `FieldContext` (label association, error state, disabled/required state).
- Implement full keyboard navigation (`Arrow*`, `Enter`, `Space`, `Escape`, `Home`/`End`), proper ARIA roles/attributes, and defensive guards against null/cyclic data.
- Never use `innerHTML` for user text.

## Step 3: Export & Type
1. Export the component from `packages/components/index.js`.
2. Add complete prop/event/ref TypeScript declarations to `packages/components/index.d.ts`.
3. Update `packages/components/AGENTS.md` and component counts in docs if a brand-new component was added.

## Step 4: Showcase & Verify
1. Add or update an interactive demo card/example in `apps/demo/` using idiomatic `.tsx`, `.scss`, `@Component`/`@Signal`, and `var(--...)` tokens.
2. Add tests in `tests/ui/` covering controlled/uncontrolled state, keyboard navigation, ARIA attributes, SSR rendering (`renderToString`), and edge cases (empty/null/cyclic inputs).
3. Run:
   - `node --test tests/ui/*.test.mjs`
   - `npm run audit`
   - `node .agents/skills/nulweld-review/scripts/check-dts.mjs`
