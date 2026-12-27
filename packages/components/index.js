// @ts-check
/**
 * @nulweld/components — First-Class Nulweld Components Plugin & 38 Fluent Components Library
 * Zero external dependencies; styled 100% by real compiled @nulweld/styles CSS.
 */

export {
  THEME_TOKEN,
  DIALOG_TOKEN,
  TOAST_TOKEN,
  applyThemeClass,
  createThemeService,
  createDialogService,
  createToastService,
  nulweldComponents,
  nulweldUI,
} from './services.js';

// Layout, Navigation & Feedback
export { NcIcon, NC_ICON_NAMES } from './components/icon.js';
export {
  NcNavbar,
  NcNavbarBrand,
  NcNavbarSpacer,
  NcNavbarActions,
  NcNavbarRow,
} from './components/navbar.js';
export { NcLayout } from './components/layout.js';
export { NcButton } from './components/button.js';
export { NcBadge } from './components/badge.js';
export { NcCard } from './components/card.js';
export { NcAlert } from './components/alert.js';
export { NcChip } from './components/chip.js';
export { NcSpinner } from './components/spinner.js';
export { NcProgressBar, getProductionProgressStatus } from './components/progress-bar.js';
export { NcTooltip } from './components/tooltip.js';

// Forms, Data Display, Performance & Overlays
export { NcField, NcInput } from './components/input.js';
export { NcSelect, NcOption } from './components/select.js';
export { NcAutocomplete } from './components/autocomplete.js';
export { NcDatepicker } from './components/datepicker.js';
export { NcCheckbox } from './components/checkbox.js';
export { NcToggle } from './components/toggle.js';
export { NcRadioGroup, NcRadioButton } from './components/radio.js';
export { NcSlider } from './components/slider.js';
export { NcFileUpload } from './components/file-upload.js';
export { NcTabs, NcTab } from './components/tabs.js';
export { NcAccordion, NcAccordionItem } from './components/accordion.js';
export { NcTable } from './components/table.js';
export { NcPaginator, buildPages } from './components/paginator.js';
export { NcTree } from './components/tree.js';
export { NcVirtualScroll } from './components/virtual-scroll.js';
export { NcInfiniteScroll } from './components/infinite-scroll.js';
export { NcDialogHost } from './components/dialog.js';
export { NcToastHost } from './components/toast.js';
export { NcMenu, NcMenuItem, NcMenuSeparator } from './components/menu.js';

// Extended Nulweld Components (Overlays, Navigation & Feedback)
export { NcDrawer } from './components/drawer.js';
export { NcBreadcrumb } from './components/breadcrumb.js';
export { NcPopover } from './components/popover.js';
export { NcSkeleton } from './components/skeleton.js';
export { NcAvatar, NcAvatarGroup, extractInitials } from './components/avatar.js';
export { NcStepper } from './components/stepper.js';
export { NcDivider } from './components/divider.js';
export { NcEmptyState } from './components/empty-state.js';
