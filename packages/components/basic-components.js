// @ts-check
/**
 * @nulweld/components — Backwards-compatible re-export shim for basic, layout, and feedback components.
 * All components live in modular files under `./components/`.
 */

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
