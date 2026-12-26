# `@nulweld/ui`

**Zero-dependency 30/30 1:1 Resolve Components UI library, theming, native dialog, and toast plugin for Nulweld.**

`@nulweld/ui` provides 30 accessible, Signal-native, SSR-safe components that emit exact 1:1 DOM structures and CSS classes styled purely by `@nulweld/styles` (775 Fluent Design tokens across Light `.rc-theme-default` and Dark `.rc-theme-dark` themes).

- **0 external dependencies**, **0 `node:*` imports** (strictly browser-safe)
- **30/30 component parity** with `@nulweld/styles`
- **Signal-first reactivity**: pass `ReadonlySignal<T>` directly to controlled props (`value`, `checked`, `disabled`, `loading`, `options`, `nodes`, `items`, `hasMore`, etc.)
- **WAI-ARIA keyboard navigation** across comboboxes, datepickers, trees, tabs, menus, dialogs, radio groups, and accordions
- **SSR & Hydration safe**: zero browser-global crashes during `renderToString()`, deterministic initial markup

---

## Setup & Import Map

Declare `@nulweld/ui` and `@nulweld/styles/` in `nulweld.json`:

```json
{
  "imports": {
    "@nulweld/web": "/packages/core/index.js",
    "@nulweld/ui": "/packages/ui/index.js",
    "@nulweld/styles/": "/packages/styles/"
  }
}
```

Install the `nulweldUI` plugin once when creating your app:

```tsx
import { createApp } from '@nulweld/web';
import { nulweldUI } from '@nulweld/ui';
import { App } from './app.tsx';

const app = createApp(App);
app.use(
  nulweldUI({
    theme: 'default', // 'default' | 'dark'
    stylesHref: '/packages/styles/nulweld-styles.css', // set null if loading CSS manually
  }),
);
app.mount('#app');
```

---

## Quick Start

```tsx
import { Component, Signal, inject } from '@nulweld/web';
import {
  RcCard,
  RcField,
  RcAutocomplete,
  RcDatepicker,
  RcButton,
  THEME_TOKEN,
  TOAST_TOKEN,
} from '@nulweld/ui';

@Component()
export class QuickDemo extends Component {
  private readonly themeService = inject(THEME_TOKEN);
  private readonly toast = inject(TOAST_TOKEN);

  @Signal() framework: string = '';
  @Signal() releaseDate: string | null = '2026-06-01';

  render() {
    const { theme, toggleTheme } = this.themeService;

    return (
      <RcCard
        title="Nulweld UI Quick Start"
        headerActions={
          <RcButton variant="ghost" size="sm" onClick={toggleTheme}>
            Theme: {theme.value}
          </RcButton>
        }
      >
        <RcField label="Package">
          <RcAutocomplete
            value={this.framework}
            options={['@nulweld/web', '@nulweld/ui', '@nulweld/server', '@nulweld/orm']}
            placeholder="Search packages..."
            onChange={(v) => { this.framework = v; }}
          />
        </RcField>

        <RcField label="Target Date">
          <RcDatepicker
            value={this.releaseDate}
            onChange={(iso) => { this.releaseDate = iso; }}
          />
        </RcField>

        <RcButton
          onClick={() =>
            this.toast.show({
              status: 'success',
              title: 'Saved',
              message: `${this.framework || 'Package'} scheduled for ${this.releaseDate ?? 'TBD'}`,
            })
          }
        >
          Notify
        </RcButton>
      </RcCard>
    );
  }
}
```

---

## Plugin Services & DI Tokens

Inject UI services anywhere using `inject(TOKEN)` from `@nulweld/web` (or `@Inject(TOKEN)` on Class Components):

| Token / Export | Usage | Capabilities |
| --- | --- | --- |
| `THEME_TOKEN` | `inject(THEME_TOKEN)` | `{ theme: Signal<string>, setTheme(name), toggleTheme() }` — toggles `.rc-theme-<name>` on `<html>` |
| `DIALOG_TOKEN` | `inject(DIALOG_TOKEN)` | `open({ title, content, footer?, size?, onClose? })`, `confirm({ title?, message?, status? }) => Promise<boolean>`, `closeAll()`, `dialogs` |
| `TOAST_TOKEN` | `inject(TOAST_TOKEN)` | `show({ message, title?, status?, durationMs? }) => id`, `dismiss(id)`, `clear()`, `toasts` |
| `applyThemeClass(name)` | direct helper | Validates `/^[a-zA-Z0-9_-]+$/` and swaps `.rc-theme-*` on `document.documentElement` |

---

## Complete 30-Component API Catalog

All components can be imported from the root entry `@nulweld/ui` or individually from `@nulweld/ui/components/<name>.js`.

### Layout & Navigation (5)

| Component | Module | Description |
| --- | --- | --- |
| `RcNavbar`, `RcNavbarBrand`, `RcNavbarSpacer`, `RcNavbarActions`, `RcNavbarRow` | `components/navbar.js` | Sticky/fixed/static top navigation bar (`color='default'\|'primary'`) |
| `RcLayout` | `components/layout.js` | Full app shell composing `<rc-navbar>`, `<rc-sidenav-container>`, `<RcDialogHost>`, `<RcToastHost>` |
| `RcTabs`, `RcTab` | `components/tabs.js` | Accessible tablist with Arrow/Home/End focus management and instance-scoped IDs |
| `RcAccordion`, `RcAccordionItem` | `components/accordion.js` | Single/multiple animated grid collapse panels with `inert` collapsed regions |
| `RcMenu`, `RcMenuItem`, `RcMenuSeparator` | `components/menu.js` | Triggered dropdown menu with Arrow/Home/End/Escape focus management & fixed overlay escape |

### Form Controls (10)

| Component | Module | Description |
| --- | --- | --- |
| `RcButton` | `components/button.js` | Filled/outline/ghost button or anchor with 6 statuses, sizes, `iconOnly`, and `loading` spinner |
| `RcField`, `RcInput` | `components/input.js` | Accessible field wrapper (labels, hints, validation errors via `FieldContext`) + single/multiline inputs |
| `RcSelect`, `RcOption` | `components/select.js` | Single/multi-select with search filter, keyboard navigation, and fixed overlay positioning |
| `RcAutocomplete` | `components/autocomplete.js` | Combobox with local/async `filterFn`, `debounceMs`, `minChars`, loading spinner, clear button, custom `renderOption` |
| `RcDatepicker` | `components/datepicker.js` | `date`, `datetime`, and `time` modes; days/months/years drill-down; min/max/`disabledDate`; keyboard calendar grid |
| `RcCheckbox` | `components/checkbox.js` | Controlled/uncontrolled checkbox with indeterminate state and `FieldContext` wiring |
| `RcToggle` | `components/toggle.js` | Accessible switch (`role="switch"`) with `sm`/`md`/`lg` sizes |
| `RcRadioGroup`, `RcRadioButton` | `components/radio.js` | Radio group with roving tabindex and Arrow-key navigation |
| `RcSlider` | `components/slider.js` | Range input with filled track, optional value row, and capped tick marks |
| `RcFileUpload` | `components/file-upload.js` | Drag-and-drop & keyboard dropzone with `accept`, `maxFileSize`, `maxFiles`, custom `validateFile`, and file list |

### Data Display & Performance (7)

| Component | Module | Description |
| --- | --- | --- |
| `RcCard` | `components/card.js` | Elevated/bordered container with header, subtitle, actions, body, and footer slots |
| `RcTable` | `components/table.js` | Sortable data table with custom cell renderers, clickable rows, and empty state |
| `RcPaginator`, `buildPages` | `components/paginator.js` | Page-size selector, range summary, ellipsis pagination buttons, and first/prev/next/last controls |
| `RcTree` | `components/tree.js` | Hierarchical treeview with WAI-ARIA roving tabindex, single/multi selection, optional checkboxes, custom `renderNode` |
| `RcVirtualScroll` | `components/virtual-scroll.js` | O(1) fixed-height virtualized viewport with `overscan`, `ResizeObserver`, `onRangeChange`, and SSR initial slice |
| `RcInfiniteScroll` | `components/infinite-scroll.js` | `IntersectionObserver` + scroll-fallback loader with async re-entrancy guard and end marker |
| `RcIcon`, `RC_ICON_NAMES` | `components/icon.js` | 53 crisp zero-dep 24x24 inline SVG icons with prototype-safe lookup and size sanitization |

### Feedback & Status (5)

| Component | Module | Description |
| --- | --- | --- |
| `RcAlert` | `components/alert.js` | Contextual `info`/`success`/`warning`/`danger` alerts in `subtle`/`filled`/`outline` variants |
| `RcBadge` | `components/badge.js` | Inline semantic status pills (`filled` or `outline`) |
| `RcChip` | `components/chip.js` | Interactive/selectable/closeable tag and filter chips |
| `RcSpinner` | `components/spinner.js` | Accessible loading indicator with status colors and optional message |
| `RcProgressBar`, `getProductionProgressStatus` | `components/progress-bar.js` | Linear and circular progress indicators with determinate/indeterminate and striped modes |

### Overlays (3)

| Component | Module | Description |
| --- | --- | --- |
| `RcDialogHost` | `components/dialog.js` | Native top-layer `<dialog>` host wired to `DIALOG_TOKEN` with SSR hydration promotion |
| `RcToastHost` | `components/toast.js` | 6-position live-region toast stack wired to `TOAST_TOKEN` |
| `RcTooltip` | `components/tooltip.js` | Hover/focus/Escape accessible tooltip with `aria-describedby` |

---

## Security & SSR Notes

- Zero `innerHTML`, `dangerouslySetInnerHTML`, `eval`, or `new Function`.
- `RcIcon` uses `Object.create(null)` maps and validates `size` strings against CSS injection.
- `applyThemeClass()` validates theme names against `/^[a-zA-Z0-9_-]+$/`.
- All components run cleanly under `renderToString()` without requiring `window` or `document`.

## License

MIT
