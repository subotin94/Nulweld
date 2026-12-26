# `@nulweld/styles` — Agent Quick Reference

Zero-dependency pure native CSS design system **compiled directly from the real `@resolve-components/theme` SCSS source** via `sync-styles.mjs` + `packages/cli/scss-compiler.mjs` (zero hand-written component CSS!).

## Sync Pipeline (`sync-styles.mjs`)

Regenerate all CSS and `sync-manifest.json` directly from `@resolve-components/theme` SCSS:
```bash
npm run sync:styles
# or custom source path (monorepo src/lib or npm-installed @resolve-components/theme):
node packages/styles/sync-styles.mjs --from <path>
```

Outputs:
- `tokens.css` — 775 CSS custom properties compiled from `styles/theming/_mapping.scss`, `styles/themes/_default.scss` (`:root, .rc-theme-default`), and `styles/themes/_dark.scss` (`.rc-theme-dark`).
- `base.css` — Compiled from real `styles/_globals.scss` inside `@layer rc.base`.
- `components/rc-*.css` & `components.css` — All 30 real Resolve Component stylesheets (`accordion`, `alert`, `autocomplete`, `badge`, `button`, `card`, `checkbox`, `chip`, `datepicker`, `dialog`, `file-upload`, `icon`, `infinite-scroll`, `input`, `menu`, `navbar`, `paginator`, `progress-bar`, `radio`, `select`, `sidenav`, `slider`, `spinner`, `table`, `tabs`, `toast`, `toggle`, `tooltip`, `tree`, `virtual-scroll`) compiled into `@layer rc.components`.
- `bridge.css` — Minimal light-DOM host display + zero-CDK overlay bridge (`dialog.rc-dialog-native::backdrop`, fixed toast stack, select/menu/tooltip overlay anchoring, layout & card slots) driven 100% by `var(--*)` Resolve tokens.
- `nulweld-styles.css` — Single zero-waterfall combined bundle (`tokens.css` + `base.css` + `components.css` + `bridge.css`).
- `sync-manifest.json` — Deterministic provenance manifest with SHA-256 hashes of every source `.scss` file, selector map, and token count.

## Cascade Layers

```css
@layer rc.reset, rc.tokens, rc.base, rc.components;
```
Unlayered app CSS (`demo/styles.scss`) overrides layered library styles cleanly without `!important`.

## Themes

Apply one theme class on `<html>` (`document.documentElement`) or any container:
- `.rc-theme-default` (Light — default on `:root`, `color-scheme: light`)
- `.rc-theme-dark` (Dark — `color-scheme: dark`, all dark semantic & component token aliases re-bound)
