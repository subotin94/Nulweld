---
name: nulweld-ui-page
description: >-
  Build or polish a Nulweld UI page or component in .tsx and .scss using
  @nulweld/components components and @nulweld/styles Fluent Light/Dark tokens with SSR
  hydration safety. Use when creating or styling frontend pages.
---

# Build an Idiomatic Nulweld UI Page

1. Look up exact component props and Fluent CSS tokens first via MCP `nulweld_ui_tokens` (never invent CSS custom properties or hardcode hex colors).
2. Write `@Component()` classes in `.tsx` using `@Signal()`, `@Computed()`, `@Effect()`, and `inject()` (never React `use*` prefixes).
3. Use `@nulweld/components` **Nulweld Components** (`Nc*`: `NcLayout`, `NcNavbar`, `NcCard`, `NcField`, `NcInput`, `NcSelect`, `NcTable`, `NcButton`, `NcDialogHost`, `NcDrawer`, `NcBreadcrumb`, `NcPopover`, `NcSkeleton`, `NcAvatar`, `NcStepper`, `NcDivider`, `NcEmptyState`, `DIALOG_TOKEN`, `TOAST_TOKEN`, `THEME_TOKEN`) and `var(--...)` tokens in `.scss`.
4. Ensure SSR safety (`getSsrState()`, `createId()`) and clean teardown in `onDestroy()`.
5. Verify with `nulweld audit --json` and `nulweld test`.
