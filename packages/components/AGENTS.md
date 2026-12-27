# `@nulweld/components` — Nulweld Components Agent Quick Reference

First-class **Nulweld Components** UI library (38 Fluent components) and plugin for Nulweld (`@nulweld/web`). Zero external dependencies, browser-only (zero `node:*` imports), SSR-safe, styled 100% by `@nulweld/styles` (775 Fluent Light/Dark design tokens).

## Plugin Setup

```tsx
import { createApp } from '@nulweld/web';
import { nulweldComponents } from '@nulweld/components';

const app = createApp(App);
app.use(nulweldComponents({
  theme: 'default', // 'default' | 'dark'
  stylesHref: '/packages/styles/nulweld-styles.css', // set null to manage CSS manually
}));
```

`nulweldComponents()` adopts `nulweld-styles.css`, toggles `.nc-theme-<theme>` on `document.documentElement`, and provides `THEME_TOKEN`, `DIALOG_TOKEN`, and `TOAST_TOKEN`.

## Services & DI Tokens (`services.js`)

Inject UI services via `inject(TOKEN)` from `@nulweld/web` (or `@Inject(TOKEN)` on Class Components):

- `THEME_TOKEN`: `{ theme (Signal<string>), setTheme(name), toggleTheme() }`
- `DIALOG_TOKEN`: `open({ title, content, footer?, size?, onClose? }) => { id, close }`, `confirm({ title?, message?, confirmText?, cancelText?, status?, size? }) => Promise<boolean>`, `closeAll()`, `dialogs`
- `TOAST_TOKEN`: `show({ message, title?, status?, durationMs? }) => id`, `dismiss(id)`, `clear()`, `toasts`

## Modular Layout (`components/*.js`)

All 38 **Nulweld Components** (`Nc*`) live in focused modules under `packages/components/components/` (`shared.js` + 38 component modules). `basic-components.js` and `form-data-components.js` remain as backwards-compatible module path re-export shims.

### Layout & Navigation (8)
- `components/navbar.js` — `NcNavbar`, `NcNavbarBrand`, `NcNavbarSpacer`, `NcNavbarActions`, `NcNavbarRow`
- `components/layout.js` — `NcLayout` (composes `<nc-navbar>`, `<nc-sidenav-container>`, `<nc-sidenav>`, `<NcDialogHost>`, `<NcToastHost>`)
- `components/tabs.js` — `NcTabs`, `NcTab`
- `components/accordion.js` — `NcAccordion`, `NcAccordionItem`
- `components/menu.js` — `NcMenu`, `NcMenuItem`, `NcMenuSeparator`
- `components/breadcrumb.js` — `NcBreadcrumb` (accessible `<nav><ol>` trail with icons, custom separator, `maxItems` overflow expand, `aria-current="page"`)
- `components/stepper.js` — `NcStepper` (horizontal/vertical multi-step progress & clickable/linear wizard with keyboard nav)
- `components/divider.js` — `NcDivider` (horizontal/vertical `solid`/`dashed`/`dotted` separator with optional aligned label)

### Form Controls (10)
- `components/button.js` — `NcButton` (`variant='filled'|'outline'|'ghost'`, `status`, `size`, `iconOnly?`, `loading?`, `disabled?`, `as='button'|'a'`)
- `components/input.js` — `NcField`, `NcInput`
- `components/select.js` — `NcSelect`, `NcOption` (searchable, multiple, keyboard nav, fixed overlay escape)
- `components/autocomplete.js` — `NcAutocomplete` (async loading, debounce, custom `filterFn`/`renderOption`, clearable, keyboard combobox)
- `components/datepicker.js` — `NcDatepicker` (`mode='date'|'datetime'|'time'`, days/months/years views, min/max/`disabledDate`, keyboard grid nav)
- `components/checkbox.js` — `NcCheckbox`
- `components/toggle.js` — `NcToggle`
- `components/radio.js` — `NcRadioGroup`, `NcRadioButton`
- `components/slider.js` — `NcSlider`
- `components/file-upload.js` — `NcFileUpload` (drag-and-drop depth counter, `accept`/`maxFileSize`/`maxFiles`/`validateFile`, accessible file list)

### Data Display & Performance (8)
- `components/card.js` — `NcCard`
- `components/table.js` — `NcTable`
- `components/paginator.js` — `NcPaginator`, `buildPages`
- `components/tree.js` — `NcTree` (WAI-ARIA roving tabindex, single/multiple select, optional checkboxes, custom `renderNode`)
- `components/virtual-scroll.js` — `NcVirtualScroll` (O(1) fixed-height windowing, overscan, resize observer, deterministic SSR)
- `components/infinite-scroll.js` — `NcInfiniteScroll` (`IntersectionObserver` + scroll fallback, async re-entrancy guard, SSR-safe)
- `components/icon.js` — `NcIcon`, `NC_ICON_NAMES` (53 crisp zero-dep inline 24x24 SVG icons)
- `components/avatar.js` — `NcAvatar`, `NcAvatarGroup`, `extractInitials` (image + initials fallback on error, presence dot, stacked `+N` overflow)

### Feedback & Status (7)
- `components/alert.js` — `NcAlert`
- `components/badge.js` — `NcBadge`
- `components/chip.js` — `NcChip`
- `components/spinner.js` — `NcSpinner`
- `components/progress-bar.js` — `NcProgressBar`, `getProductionProgressStatus`
- `components/skeleton.js` — `NcSkeleton` (`text`, `circle`, `rect`, `card` presets + `loading={false}` content wrapper)
- `components/empty-state.js` — `NcEmptyState` (structured zero-data panel with semantic icon badge, title, description, and CTA slot)

### Overlays (5)
- `components/dialog.js` — `NcDialogHost` (native `<dialog class="nc-dialog-native">` wrapping `<nc-dialog-container class="nc-dialog">`)
- `components/drawer.js` — `NcDrawer` (native `<dialog>` top-layer slide-over sheet: `right`/`left`/`top`/`bottom`, Escape & backdrop close)
- `components/popover.js` — `NcPopover` (anchored click/hover interactive card with outside-click & Escape close and fixed-overlay escape)
- `components/toast.js` — `NcToastHost` (`<nc-toast-container>` + `<nc-toast>`)
- `components/tooltip.js` — `NcTooltip`
