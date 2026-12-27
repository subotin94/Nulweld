# `@nulweld/styles` — Agent Quick Reference

Zero-dependency pure native CSS design system for **Nulweld Components**, compiled into CSS Cascade Layers (`@layer nc.reset, nc.tokens, nc.base, nc.components;`) via `sync-styles.mjs` + `packages/cli/scss-compiler.mjs`.

## Sync Pipeline (`sync-styles.mjs`)

Regenerate all CSS and `sync-manifest.json` from the theme SCSS source:
```bash
npm run sync:styles
# or custom source path:
node packages/styles/sync-styles.mjs --from <path>
```

Outputs:
- `tokens.css` — 775 CSS custom properties (`:root, .nc-theme-default` for Light and `.nc-theme-dark` for Dark).
- `base.css` — Global typography & base styles inside `@layer nc.base`.
- `components/nc-*.css` & `components.css` — All 30 compiled Nulweld Component base stylesheets (`accordion`, `alert`, `autocomplete`, `badge`, `button`, `card`, `checkbox`, `chip`, `datepicker`, `dialog`, `file-upload`, `icon`, `infinite-scroll`, `input`, `menu`, `navbar`, `paginator`, `progress-bar`, `radio`, `select`, `sidenav`, `slider`, `spinner`, `table`, `tabs`, `toast`, `toggle`, `tooltip`, `tree`, `virtual-scroll`) compiled into `@layer nc.components`.
- `bridge.css` — Light-DOM host defaults, zero-CDK overlay bridge (`dialog.nc-dialog-native::backdrop`, fixed toast stack, select/menu/tooltip overlay anchoring, layout & card slots), and styles for the 8 extended Nulweld Components (`NcDrawer`, `NcBreadcrumb`, `NcPopover`, `NcSkeleton`, `NcAvatar`, `NcStepper`, `NcDivider`, `NcEmptyState`), driven 100% by `var(--*)` Nulweld tokens.
- `nulweld-styles.css` — Single zero-waterfall combined bundle (`tokens.css` + `base.css` + `components.css` + `bridge.css`).
- `sync-manifest.json` — Deterministic provenance manifest with SHA-256 hashes of every source `.scss` file, selector map, and token count.

## Cascade Layers

```css
@layer nc.reset, nc.tokens, nc.base, nc.components;
```
Unlayered app CSS (`apps/demo/styles.scss`) overrides layered library styles cleanly without `!important`.

## Themes

Apply one theme class on `<html>` (`document.documentElement`) or any container:
- `.nc-theme-default` (Light — default on `:root`, `color-scheme: light`)
- `.nc-theme-dark` (Dark — `color-scheme: dark`, all dark semantic & component token aliases re-bound)
