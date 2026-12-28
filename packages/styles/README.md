# `@nulweld/styles`

[Website & Docs](https://nulweld.dev/docs/ui-design-system) · [npm (`@nulweld/styles`)](https://www.npmjs.com/package/@nulweld/styles) · [GitHub Repository](https://github.com/subotin94/Nulweld) · [Issues](https://github.com/subotin94/Nulweld/issues)

Zero-dependency pure native CSS design system for **Nulweld Components**, organized into CSS Cascade Layers (`@layer nc.reset, nc.tokens, nc.base, nc.components;`), 775 Fluent Light/Dark custom properties, and 30 per-component stylesheets plus zero-CDK overlay and native-component bridge styles.

## Features

- **Zero external dependencies**: Pure native CSS + zero-dep Node compiler (`sync-styles.mjs`).
- **775 Fluent design tokens**: Full semantic, palette, spacing, typography, elevation, and per-component tokens for Light (`.nc-theme-default`) and Dark (`.nc-theme-dark`).
- **30 compiled component stylesheets + bridge**: 1:1 parity with all 38 Nulweld Components in `@nulweld/components` (`accordion`, `alert`, `autocomplete`, `badge`, `button`, `card`, `checkbox`, `chip`, `datepicker`, `dialog`, `file-upload`, `icon`, `infinite-scroll`, `input`, `menu`, `navbar`, `paginator`, `progress-bar`, `radio`, `select`, `sidenav`, `slider`, `spinner`, `table`, `tabs`, `toast`, `toggle`, `tooltip`, `tree`, `virtual-scroll`, plus `drawer`, `breadcrumb`, `popover`, `skeleton`, `avatar`, `stepper`, `divider`, and `empty-state` in `bridge.css`).
- **CSS Cascade Layers**: Unlayered application CSS overrides `@nulweld/styles` cleanly without `!important`.
- **Zero-waterfall bundle**: Load a single `nulweld-styles.css` file (no `@import` chains) or cherry-pick individual `components/nc-*.css` files.

## Quick Start

### Single Zero-Waterfall Bundle (Recommended)

```html
<html lang="en" class="nc-theme-default">
<head>
  <link rel="stylesheet" href="/packages/styles/nulweld-styles.css">
</head>
```

Or let `@nulweld/components`'s `nulweldComponents()` plugin adopt the stylesheet automatically:

```tsx
import { createApp } from '@nulweld/web';
import { nulweldComponents } from '@nulweld/components';

createApp(App)
  .use(nulweldComponents({ theme: 'default', stylesHref: '/packages/styles/nulweld-styles.css' }))
  .mount('#app');
```

### Granular Subpath Imports

| Export Path | Purpose |
| --- | --- |
| `@nulweld/styles` / `./nulweld-styles.css` | Combined zero-waterfall bundle (`tokens` + `base` + `components` + `bridge`) |
| `./tokens.css` | 775 Fluent CSS custom properties (`:root, .nc-theme-default` & `.nc-theme-dark`) |
| `./base.css` | Global typography & base styles inside `@layer nc.base` |
| `./components.css` | All 30 compiled component stylesheets inside `@layer nc.components` |
| `./components/nc-*.css` | Individual per-component stylesheets |
| `./bridge.css` | Light-DOM host defaults, native `<dialog>::backdrop`, zero-CDK overlay bridge, and extended `nc-*` component styles |
| `./sync-manifest.json` | Deterministic SHA-256 provenance manifest |

## Switching Themes

Toggle `.nc-theme-default` (Light) and `.nc-theme-dark` (Dark) on `document.documentElement` (or any subtree container):

```js
import { applyThemeClass } from '@nulweld/components';

applyThemeClass('dark');    // applies .nc-theme-dark (color-scheme: dark)
applyThemeClass('default'); // applies .nc-theme-default (color-scheme: light)
```

## Regenerating Styles

```bash
npm run sync:styles
# or specify an explicit theme source path:
node packages/styles/sync-styles.mjs --from <path-to-theme-src-lib>
# or configure via environment variable:
NULWELD_THEME_DIR=/path/to/theme/src/lib node packages/styles/sync-styles.mjs
```

`sync-styles.mjs` automatically enforces zero leaked Sass/Angular/legacy `rc-*` directives and 100% CSS custom property parity (every `var(--*)` referenced anywhere is verified to exist in `tokens.css`).

## License

MIT
