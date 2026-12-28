# `@nulweld/components` — Nulweld Components

[Website & Gallery](https://nulweld.dev/components) · [npm (`@nulweld/components`)](https://www.npmjs.com/package/@nulweld/components) · [GitHub Repository](https://github.com/subotin94/Nulweld) · [Issues](https://github.com/subotin94/Nulweld/issues)

**Zero-dependency Nulweld Components UI library (38 Fluent components), theming, native dialog, and toast plugin for Nulweld.**

`@nulweld/components` provides 38 accessible, Signal-native, SSR-safe **Nulweld Components** (`Nc*`) styled purely by `@nulweld/styles` (775 Fluent Design tokens across Light `.nc-theme-default` and Dark `.nc-theme-dark` themes).

- **0 external dependencies**, **0 `node:*` imports** (strictly browser-safe)
- **38/38 component parity** with `@nulweld/styles`
- **Signal-first reactivity**: pass `ReadonlySignal<T>` directly to controlled props (`value`, `checked`, `disabled`, `loading`, `options`, `nodes`, `items`, `hasMore`, etc.)
- **WAI-ARIA keyboard navigation** across comboboxes, datepickers, trees, tabs, menus, dialogs, drawers, steppers, radio groups, and accordions
- **SSR & Hydration safe**: zero browser-global crashes during `renderToString()`, deterministic initial markup

---

## Setup & Import Map

Declare `@nulweld/components` and `@nulweld/styles/` in `nulweld.json`:

```json
{
  "imports": {
    "@nulweld/web": "/packages/core/index.js",
    "@nulweld/components": "/packages/components/index.js",
    "@nulweld/styles/": "/packages/styles/"
  }
}
```

Install the `nulweldComponents` plugin once when creating your app:

```tsx
import { createApp } from '@nulweld/web';
import { nulweldComponents } from '@nulweld/components';
import { App } from './app.tsx';

const app = createApp(App);
app.use(
  nulweldComponents({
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
  NcCard,
  NcField,
  NcAutocomplete,
  NcDatepicker,
  NcButton,
  THEME_TOKEN,
  TOAST_TOKEN,
} from '@nulweld/components';

@Component()
export class QuickDemo extends Component {
  private readonly themeService = inject(THEME_TOKEN);
  private readonly toast = inject(TOAST_TOKEN);

  @Signal() framework: string = '';
  @Signal() releaseDate: string | null = '2026-06-01';

  render() {
    const { theme, toggleTheme } = this.themeService;

    return (
      <NcCard
        title="Nulweld Components Quick Start"
        headerActions={
          <NcButton variant="ghost" size="sm" onClick={toggleTheme}>
            Theme: {theme.value}
          </NcButton>
        }
      >
        <NcField label="Package">
          <NcAutocomplete
            value={this.framework}
            options={['@nulweld/web', '@nulweld/components', '@nulweld/server', '@nulweld/orm']}
            placeholder="Search packages..."
            onChange={(v) => { this.framework = v; }}
          />
        </NcField>

        <NcField label="Target Date">
          <NcDatepicker
            value={this.releaseDate}
            onChange={(iso) => { this.releaseDate = iso; }}
          />
        </NcField>

        <NcButton
          onClick={() =>
            this.toast.show({
              status: 'success',
              title: 'Saved',
              message: `${this.framework || 'Package'} scheduled for ${this.releaseDate ?? 'TBD'}`,
            })
          }
        >
          Notify
        </NcButton>
      </NcCard>
    );
  }
}
```

---

## Plugin Services & DI Tokens

Inject UI services anywhere using `inject(TOKEN)` from `@nulweld/web` (or `@Inject(TOKEN)` on Class Components):

| Token / Export | Usage | Capabilities |
| --- | --- | --- |
| `THEME_TOKEN` | `inject(THEME_TOKEN)` | `{ theme: Signal<string>, setTheme(name), toggleTheme() }` — toggles `.nc-theme-<name>` on `<html>` |
| `DIALOG_TOKEN` | `inject(DIALOG_TOKEN)` | `open({ title, content, footer?, size?, onClose? })`, `confirm({ title?, message?, status? }) => Promise<boolean>`, `closeAll()`, `dialogs` |
| `TOAST_TOKEN` | `inject(TOAST_TOKEN)` | `show({ message, title?, status?, durationMs? }) => id`, `dismiss(id)`, `clear()`, `toasts` |
| `applyThemeClass(name)` | direct helper | Validates `/^[a-zA-Z0-9_-]+$/` and swaps `.nc-theme-*` on `document.documentElement` |

---

## Complete 38-Component API Catalog

All Nulweld Components can be imported from the root entry `@nulweld/components` or individually from `@nulweld/components/components/<name>.js`.

### Layout & Navigation (8)

| Component | Module | Description |
| --- | --- | --- |
| `NcNavbar`, `NcNavbarBrand`, `NcNavbarSpacer`, `NcNavbarActions`, `NcNavbarRow` | `components/navbar.js` | Sticky/fixed/static top navigation bar (`color='default'\|'primary'`) |
| `NcLayout` | `components/layout.js` | Full app shell composing `<nc-navbar>`, `<nc-sidenav-container>`, `<NcDialogHost>`, `<NcToastHost>` |
| `NcTabs`, `NcTab` | `components/tabs.js` | Accessible tablist with Arrow/Home/End focus management and instance-scoped IDs |
| `NcAccordion`, `NcAccordionItem` | `components/accordion.js` | Single/multiple animated grid collapse panels with `inert` collapsed regions |
| `NcMenu`, `NcMenuItem`, `NcMenuSeparator` | `components/menu.js` | Triggered dropdown menu with Arrow/Home/End/Escape focus management & fixed overlay escape |
| `NcBreadcrumb` | `components/breadcrumb.js` | Accessible `<nav><ol>` navigation trail with icons, custom separators, and `maxItems` overflow collapse |
| `NcStepper` | `components/stepper.js` | Horizontal/vertical multi-step progress indicator and interactive linear/non-linear wizard |
| `NcDivider` | `components/divider.js` | Horizontal or vertical `solid`/`dashed`/`dotted` separator with optional aligned label |

### Form Controls (10)

| Component | Module | Description |
| --- | --- | --- |
| `NcButton` | `components/button.js` | Filled/outline/ghost button or anchor with 6 statuses, sizes, `iconOnly`, and `loading` spinner |
| `NcField`, `NcInput` | `components/input.js` | Accessible field wrapper (labels, hints, validation errors via `FieldContext`) + single/multiline inputs |
| `NcSelect`, `NcOption` | `components/select.js` | Single/multi-select with search filter, keyboard navigation, and fixed overlay positioning |
| `NcAutocomplete` | `components/autocomplete.js` | Combobox with local/async `filterFn`, `debounceMs`, `minChars`, loading spinner, clear button, custom `renderOption` |
| `NcDatepicker` | `components/datepicker.js` | `date`, `datetime`, and `time` modes; days/months/years drill-down; min/max/`disabledDate`; keyboard calendar grid |
| `NcCheckbox` | `components/checkbox.js` | Controlled/uncontrolled checkbox with indeterminate state and `FieldContext` wiring |
| `NcToggle` | `components/toggle.js` | Accessible switch (`role="switch"`) with `sm`/`md`/`lg` sizes |
| `NcRadioGroup`, `NcRadioButton` | `components/radio.js` | Radio group with roving tabindex and Arrow-key navigation |
| `NcSlider` | `components/slider.js` | Range input with filled track, optional value row, and capped tick marks |
| `NcFileUpload` | `components/file-upload.js` | Drag-and-drop & keyboard dropzone with `accept`, `maxFileSize`, `maxFiles`, custom `validateFile`, and file list |

### Data Display & Performance (8)

| Component | Module | Description |
| --- | --- | --- |
| `NcCard` | `components/card.js` | Elevated/bordered container with header, subtitle, actions, body, and footer slots |
| `NcTable` | `components/table.js` | Sortable data table with custom cell renderers, clickable rows, and empty state |
| `NcPaginator`, `buildPages` | `components/paginator.js` | Page-size selector, range summary, ellipsis pagination buttons, and first/prev/next/last controls |
| `NcTree` | `components/tree.js` | Hierarchical treeview with WAI-ARIA roving tabindex, single/multi selection, optional checkboxes, custom `renderNode` |
| `NcVirtualScroll` | `components/virtual-scroll.js` | O(1) fixed-height virtualized viewport with `overscan`, `ResizeObserver`, `onRangeChange`, and SSR initial slice |
| `NcInfiniteScroll` | `components/infinite-scroll.js` | `IntersectionObserver` + scroll-fallback loader with async re-entrancy guard and end marker |
| `NcIcon`, `NC_ICON_NAMES` | `components/icon.js` | 53 crisp zero-dep 24x24 inline SVG icons with prototype-safe lookup and size sanitization |
| `NcAvatar`, `NcAvatarGroup`, `extractInitials` | `components/avatar.js` | Image avatar with deterministic initials fallback, presence indicator, and stacked `+N` group overflow |

### Feedback & Status (7)

| Component | Module | Description |
| --- | --- | --- |
| `NcAlert` | `components/alert.js` | Contextual `info`/`success`/`warning`/`danger` alerts in `subtle`/`filled`/`outline` variants |
| `NcBadge` | `components/badge.js` | Inline semantic status pills (`filled` or `outline`) |
| `NcChip` | `components/chip.js` | Interactive/selectable/closeable tag and filter chips |
| `NcSpinner` | `components/spinner.js` | Accessible loading indicator with status colors and optional message |
| `NcProgressBar`, `getProductionProgressStatus` | `components/progress-bar.js` | Linear and circular progress indicators with determinate/indeterminate and striped modes |
| `NcSkeleton` | `components/skeleton.js` | Animated loading placeholders (`text`, `circle`, `rect`, `card`) with `loading={false}` content wrapper |
| `NcEmptyState` | `components/empty-state.js` | Structured zero-data state panel with semantic icon badge, title, description, and CTA slot |

### Overlays (5)

| Component | Module | Description |
| --- | --- | --- |
| `NcDialogHost` | `components/dialog.js` | Native top-layer `<dialog>` host wired to `DIALOG_TOKEN` with SSR hydration promotion |
| `NcDrawer` | `components/drawer.js` | Native top-layer `<dialog>` slide-over sheet (`right`, `left`, `top`, `bottom`) with Escape & backdrop close |
| `NcPopover` | `components/popover.js` | Anchored click/hover interactive popover card with outside-click & Escape dismissal |
| `NcToastHost` | `components/toast.js` | 6-position live-region toast stack wired to `TOAST_TOKEN` |
| `NcTooltip` | `components/tooltip.js` | Hover/focus/Escape accessible tooltip with `aria-describedby` |

---

## Security & SSR Notes

- Zero `innerHTML`, `dangerouslySetInnerHTML`, `eval`, or `new Function`.
- `NcIcon` uses `Object.create(null)` maps and validates `size` strings against CSS injection.
- `applyThemeClass()` validates theme names against `/^[a-zA-Z0-9_-]+$/`.
- All components run cleanly under `renderToString()` without requiring `window` or `document`.

## License

MIT
