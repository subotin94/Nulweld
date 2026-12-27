# `@nulweld/ui` — Agent Quick Reference

First-class 30/30 1:1 Resolve Components UI plugin for Nulweld (`@nulweld/web`). Zero external dependencies, browser-only (zero `node:*` imports), SSR-safe, styled 100% by the real compiled `@nulweld/styles` CSS synced from `@resolve-components/theme`.

## Plugin Setup

```tsx
import { createApp } from '@nulweld/web';
import { nulweldUI } from '@nulweld/ui';

const app = createApp(App);
app.use(nulweldUI({
  theme: 'default', // 'default' | 'dark'
  stylesHref: '/packages/styles/nulweld-styles.css', // set null to manage CSS manually
}));
```

`nulweldUI()` adopts `nulweld-styles.css`, toggles `.rc-theme-<theme>` on `document.documentElement`, and provides `THEME_TOKEN`, `DIALOG_TOKEN`, and `TOAST_TOKEN`.

## Services & DI Tokens (`services.js`)

Inject UI services via `inject(TOKEN)` from `@nulweld/web` (or `@Inject(TOKEN)` on Class Components):

- `THEME_TOKEN`: `{ theme (Signal<string>), setTheme(name), toggleTheme() }`
- `DIALOG_TOKEN`: `open({ title, content, footer?, size?, onClose? }) => { id, close }`, `confirm({ title?, message?, confirmText?, cancelText?, status?, size? }) => Promise<boolean>`, `closeAll()`, `dialogs`
- `TOAST_TOKEN`: `show({ message, title?, status?, durationMs? }) => id`, `dismiss(id)`, `clear()`, `toasts`

## Modular Layout (`components/*.js`)

All 30 Resolve Components live in focused modules under `packages/ui/components/` (`shared.js` + 30 component modules). `basic-components.js` and `form-data-components.js` remain as backwards-compatible re-export shims.

### Layout & Navigation (5)
- `components/navbar.js` — `RcNavbar`, `RcNavbarBrand`, `RcNavbarSpacer`, `RcNavbarActions`, `RcNavbarRow`
- `components/layout.js` — `RcLayout` (composes `<rc-navbar>`, `<rc-sidenav-container>`, `<rc-sidenav>`, `<RcDialogHost>`, `<RcToastHost>`)
- `components/tabs.js` — `RcTabs`, `RcTab`
- `components/accordion.js` — `RcAccordion`, `RcAccordionItem`
- `components/menu.js` — `RcMenu`, `RcMenuItem`, `RcMenuSeparator`

### Form Controls (10)
- `components/button.js` — `RcButton` (`variant='filled'|'outline'|'ghost'`, `status`, `size`, `iconOnly?`, `loading?`, `disabled?`, `as='button'|'a'`)
- `components/input.js` — `RcField`, `RcInput`
- `components/select.js` — `RcSelect`, `RcOption` (searchable, multiple, keyboard nav, fixed overlay escape)
- `components/autocomplete.js` — `RcAutocomplete` (async loading, debounce, custom `filterFn`/`renderOption`, clearable, keyboard combobox)
- `components/datepicker.js` — `RcDatepicker` (`mode='date'|'datetime'|'time'`, days/months/years views, min/max/`disabledDate`, keyboard grid nav)
- `components/checkbox.js` — `RcCheckbox`
- `components/toggle.js` — `RcToggle`
- `components/radio.js` — `RcRadioGroup`, `RcRadioButton`
- `components/slider.js` — `RcSlider`
- `components/file-upload.js` — `RcFileUpload` (drag-and-drop depth counter, `accept`/`maxFileSize`/`maxFiles`/`validateFile`, accessible file list)

### Data Display & Performance (7)
- `components/card.js` — `RcCard`
- `components/table.js` — `RcTable`
- `components/paginator.js` — `RcPaginator`, `buildPages`
- `components/tree.js` — `RcTree` (WAI-ARIA roving tabindex, single/multiple select, optional checkboxes, custom `renderNode`)
- `components/virtual-scroll.js` — `RcVirtualScroll` (O(1) fixed-height windowing, overscan, resize observer, deterministic SSR)
- `components/infinite-scroll.js` — `RcInfiniteScroll` (`IntersectionObserver` + scroll fallback, async re-entrancy guard, SSR-safe)
- `components/icon.js` — `RcIcon`, `RC_ICON_NAMES` (53 crisp zero-dep inline 24x24 SVG icons)

### Feedback & Status (5)
- `components/alert.js` — `RcAlert`
- `components/badge.js` — `RcBadge`
- `components/chip.js` — `RcChip`
- `components/spinner.js` — `RcSpinner`
- `components/progress-bar.js` — `RcProgressBar`, `getProductionProgressStatus`

### Overlays (3)
- `components/dialog.js` — `RcDialogHost` (native `<dialog class="rc-dialog-native">` wrapping `<rc-dialog-container class="rc-dialog">`)
- `components/toast.js` — `RcToastHost` (`<rc-toast-container>` + `<rc-toast>`)
- `components/tooltip.js` — `RcTooltip`

### Nulweld-Native Components (`Nc*` — 8)
Token-pure Nulweld components styled via `@nulweld/styles` (`bridge.css` / `nulweld-styles.css`) for Light & Dark parity:
- `components/drawer.js` — `NcDrawer` (native `<dialog>` top-layer slide-over sheet: `right`/`left`/`top`/`bottom`, Escape & backdrop close)
- `components/breadcrumb.js` — `NcBreadcrumb` (accessible `<nav><ol>` trail with icons, custom separator, `maxItems` overflow expand, `aria-current="page"`)
- `components/popover.js` — `NcPopover` (anchored click/hover interactive card with outside-click & Escape close and fixed-overlay escape)
- `components/skeleton.js` — `NcSkeleton` (`text`, `circle`, `rect`, `card` presets + `loading={false}` content wrapper)
- `components/avatar.js` — `NcAvatar`, `NcAvatarGroup`, `extractInitials` (image + initials fallback on error, presence dot, stacked `+N` overflow)
- `components/stepper.js` — `NcStepper` (horizontal/vertical multi-step progress & clickable/linear wizard with keyboard nav)
- `components/divider.js` — `NcDivider` (horizontal/vertical `solid`/`dashed`/`dotted` separator with optional aligned label)
- `components/empty-state.js` — `NcEmptyState` (structured zero-data panel with semantic icon badge, title, description, and CTA slot)
