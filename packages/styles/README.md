# `@nulweld/styles`

Zero-dependency pure native CSS design system compiled directly from `@resolve-components/theme` SCSS into CSS Cascade Layers (`@layer rc.reset, rc.tokens, rc.base, rc.components;`), 775 Fluent Light/Dark custom properties, and 30 per-component stylesheets.

## Features

- **Zero external dependencies**: Pure native CSS + zero-dep Node compiler (`sync-styles.mjs`).
- **775 Fluent design tokens**: Full semantic, palette, spacing, typography, elevation, and per-component tokens for Light (`.rc-theme-default`) and Dark (`.rc-theme-dark`).
- **30 compiled component stylesheets**: 1:1 parity with every component in `@nulweld/ui` (`accordion`, `alert`, `autocomplete`, `badge`, `button`, `card`, `checkbox`, `chip`, `datepicker`, `dialog`, `file-upload`, `icon`, `infinite-scroll`, `input`, `menu`, `navbar`, `paginator`, `progress-bar`, `radio`, `select`, `sidenav`, `slider`, `spinner`, `table`, `tabs`, `toast`, `toggle`, `tooltip`, `tree`, `virtual-scroll`).
- **CSS Cascade Layers**: Unlayered application CSS overrides `@nulweld/styles` cleanly without `!important`.
- **Zero-waterfall bundle**: Load a single `nulweld-styles.css` file (no `@import` chains) or cherry-pick individual `components/rc-*.css` files.

## Quick Start

### Single Zero-Waterfall Bundle (Recommended)

```html
<html lang="en" class="rc-theme-default">
<head>
  <link rel="stylesheet" href="/packages/styles/nulweld-styles.css">
</head>
```

Or let `@nulweld/ui`'s `nulweldUI()` plugin adopt the stylesheet automatically:

```tsx
import { createApp } from '@nulweld/web';
import { nulweldUI } from '@nulweld/ui';

createApp(App)
  .use(nulweldUI({ theme: 'default', stylesHref: '/packages/styles/nulweld-styles.css' }))
  .mount('#app');
```

### Granular Subpath Imports

| Export Path | Purpose |
| --- | --- |
| `@nulweld/styles` / `./nulweld-styles.css` | Combined zero-waterfall bundle (`tokens` + `base` + `components` + `bridge`) |
| `./tokens.css` | 775 Fluent CSS custom properties (`:root, .rc-theme-default` & `.rc-theme-dark`) |
| `./base.css` | Global typography & base styles inside `@layer rc.base` |
| `./components.css` | All 30 compiled component stylesheets inside `@layer rc.components` |
| `./components/rc-*.css` | Individual per-component stylesheets |
| `./bridge.css` | Light-DOM host defaults, native `<dialog>::backdrop`, and zero-CDK overlay bridge |
| `./sync-manifest.json` | Deterministic SHA-256 provenance manifest |

## Switching Themes

Toggle `.rc-theme-default` (Light) and `.rc-theme-dark` (Dark) on `document.documentElement` (or any subtree container):

```js
import { applyThemeClass } from '@nulweld/ui';

applyThemeClass('dark');    // applies .rc-theme-dark (color-scheme: dark)
applyThemeClass('default'); // applies .rc-theme-default (color-scheme: light)
```

## Regenerating from `@resolve-components/theme`

```bash
npm run sync:styles
# or specify an explicit theme source path:
node packages/styles/sync-styles.mjs --from <path-to-theme-src-lib>
# or configure via environment variable:
RESOLVE_COMPONENTS_DIR=/path/to/theme/src/lib node packages/styles/sync-styles.mjs
```

`sync-styles.mjs` automatically enforces zero leaked Sass/Angular directives (`rc-theme(`, `@include rc-`, `:host`, `::ng-deep`) and 100% CSS custom property parity (every `var(--*)` referenced anywhere is verified to exist in `tokens.css`).

## License

MIT
