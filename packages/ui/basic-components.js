// @ts-check
/**
 * @nulweld/ui — Backwards-compatible re-export shim for basic, layout, and feedback components.
 * All components live in modular files under `./components/`.
 */

export { RcIcon, RC_ICON_NAMES } from './components/icon.js';
export {
  RcNavbar,
  RcNavbarBrand,
  RcNavbarSpacer,
  RcNavbarActions,
  RcNavbarRow,
} from './components/navbar.js';
export { RcLayout } from './components/layout.js';
export { RcButton } from './components/button.js';
export { RcBadge } from './components/badge.js';
export { RcCard } from './components/card.js';
export { RcAlert } from './components/alert.js';
export { RcChip } from './components/chip.js';
export { RcSpinner } from './components/spinner.js';
export { RcProgressBar, getProductionProgressStatus } from './components/progress-bar.js';
export { RcTooltip } from './components/tooltip.js';
