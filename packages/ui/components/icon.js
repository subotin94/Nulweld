// @ts-check
/**
 * `<rc-icon>` — 1:1 Resolve Components icon backed by zero-dep inline SVGs.
 */

import { h } from '../../core/index.js';
import { cx, unwrap } from './shared.js';

/** @type {Record<string, string>} */
const ICON_ALIASES = Object.assign(Object.create(null), {
  'chevron-back': 'chevron-left',
  'chevron-back-outline': 'chevron-left',
  'chevron-forward': 'chevron-right',
  'chevron-forward-outline': 'chevron-right',
  'arrow_drop_down': 'chevron-down',
  'arrow-drop-down': 'chevron-down',
  'checkmark-circle': 'checkmark-circle-2',
  'checkmark-circle-outline': 'checkmark-circle-2',
  'checkmark-circle-2-outline': 'checkmark-circle-2',
  'trash-2': 'trash',
  'trash-2-outline': 'trash',
  'edit-2': 'edit',
  'edit-2-outline': 'edit',
  'settings-2': 'settings',
  'settings-2-outline': 'settings',
  'funnel': 'filter',
  'cloud-upload': 'upload',
  'cloud-upload-outline': 'upload',
  'book-open': 'book',
  'hard-drive': 'database',
});

/**
 * Zero-dependency SVG primitive specs (24x24 viewBox, stroke/fill currentColor)
 * covering all 30 Nulweld UI controls and developer/enterprise iconography.
 * @type {Record<string, Array<[string, Record<string, string | number>]>>}
 */
const ICON_SHAPES = Object.assign(Object.create(null), {
  plus: [
    ['path', { d: 'M12 5v14M5 12h14', stroke: 'currentColor', 'stroke-width': 2, 'stroke-linecap': 'round' }],
  ],
  minus: [
    ['path', { d: 'M5 12h14', stroke: 'currentColor', 'stroke-width': 2, 'stroke-linecap': 'round' }],
  ],
  search: [
    ['circle', { cx: 11, cy: 11, r: 7, fill: 'none', stroke: 'currentColor', 'stroke-width': 2 }],
    ['path', { d: 'M20 20l-3.5-3.5', stroke: 'currentColor', 'stroke-width': 2, 'stroke-linecap': 'round' }],
  ],
  close: [
    ['path', { d: 'M18 6L6 18M6 6l12 12', stroke: 'currentColor', 'stroke-width': 2, 'stroke-linecap': 'round' }],
  ],
  'close-circle': [
    ['circle', { cx: 12, cy: 12, r: 9, fill: 'none', stroke: 'currentColor', 'stroke-width': 2 }],
    ['path', { d: 'M15 9l-6 6M9 9l6 6', stroke: 'currentColor', 'stroke-width': 2, 'stroke-linecap': 'round' }],
  ],
  checkmark: [
    ['path', { d: 'M5 13l4 4L19 7', fill: 'none', stroke: 'currentColor', 'stroke-width': 2.2, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }],
  ],
  'checkmark-circle-2': [
    ['circle', { cx: 12, cy: 12, r: 9, fill: 'none', stroke: 'currentColor', 'stroke-width': 2 }],
    ['path', { d: 'M8.5 12.5l2.5 2.5 4.5-5', fill: 'none', stroke: 'currentColor', 'stroke-width': 2, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }],
  ],
  'alert-circle': [
    ['circle', { cx: 12, cy: 12, r: 9, fill: 'none', stroke: 'currentColor', 'stroke-width': 2 }],
    ['path', { d: 'M12 8v4', stroke: 'currentColor', 'stroke-width': 2, 'stroke-linecap': 'round' }],
    ['circle', { cx: 12, cy: 16, r: 1, fill: 'currentColor' }],
  ],
  'alert-triangle': [
    ['path', { d: 'M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z', fill: 'none', stroke: 'currentColor', 'stroke-width': 2, 'stroke-linejoin': 'round' }],
    ['path', { d: 'M12 9v4', stroke: 'currentColor', 'stroke-width': 2, 'stroke-linecap': 'round' }],
    ['circle', { cx: 12, cy: 17, r: 1, fill: 'currentColor' }],
  ],
  info: [
    ['circle', { cx: 12, cy: 12, r: 9, fill: 'none', stroke: 'currentColor', 'stroke-width': 2 }],
    ['path', { d: 'M12 11v5', stroke: 'currentColor', 'stroke-width': 2, 'stroke-linecap': 'round' }],
    ['circle', { cx: 12, cy: 8, r: 1, fill: 'currentColor' }],
  ],
  sun: [
    ['circle', { cx: 12, cy: 12, r: 4, fill: 'none', stroke: 'currentColor', 'stroke-width': 2 }],
    ['path', { d: 'M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M4.93 19.07l1.41-1.41M17.66 6.34l1.41-1.41', stroke: 'currentColor', 'stroke-width': 2, 'stroke-linecap': 'round' }],
  ],
  moon: [
    ['path', { d: 'M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z', fill: 'none', stroke: 'currentColor', 'stroke-width': 2, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }],
  ],
  'chevron-down': [
    ['path', { d: 'M6 9l6 6 6-6', fill: 'none', stroke: 'currentColor', 'stroke-width': 2, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }],
  ],
  'chevron-up': [
    ['path', { d: 'M18 15l-6-6-6 6', fill: 'none', stroke: 'currentColor', 'stroke-width': 2, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }],
  ],
  'chevron-right': [
    ['path', { d: 'M9 6l6 6-6 6', fill: 'none', stroke: 'currentColor', 'stroke-width': 2, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }],
  ],
  'chevron-left': [
    ['path', { d: 'M15 6l-6 6 6 6', fill: 'none', stroke: 'currentColor', 'stroke-width': 2, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }],
  ],
  'arrow-back': [
    ['path', { d: 'M19 12H5M12 19l-7-7 7-7', fill: 'none', stroke: 'currentColor', 'stroke-width': 2, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }],
  ],
  'arrow-forward': [
    ['path', { d: 'M5 12h14M12 5l7 7-7 7', fill: 'none', stroke: 'currentColor', 'stroke-width': 2, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }],
  ],
  'arrow-up': [
    ['path', { d: 'M12 19V5M5 12l7-7 7 7', fill: 'none', stroke: 'currentColor', 'stroke-width': 2, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }],
  ],
  'arrow-down': [
    ['path', { d: 'M12 5v14M19 12l-7 7-7-7', fill: 'none', stroke: 'currentColor', 'stroke-width': 2, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }],
  ],
  layers: [
    ['path', { d: 'M12 3l9 4.5-9 4.5-9-4.5L12 3z', fill: 'none', stroke: 'currentColor', 'stroke-width': 2, 'stroke-linejoin': 'round' }],
    ['path', { d: 'M3 12l9 4.5 9-4.5M3 16.5L12 21l9-4.5', fill: 'none', stroke: 'currentColor', 'stroke-width': 2, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }],
  ],
  'file-text': [
    ['path', { d: 'M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z', fill: 'none', stroke: 'currentColor', 'stroke-width': 2, 'stroke-linejoin': 'round' }],
    ['path', { d: 'M14 2v6h6M8 13h8M8 17h6', fill: 'none', stroke: 'currentColor', 'stroke-width': 2, 'stroke-linecap': 'round' }],
  ],
  cube: [
    ['path', { d: 'M21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16z', fill: 'none', stroke: 'currentColor', 'stroke-width': 2, 'stroke-linejoin': 'round' }],
    ['path', { d: 'M3.27 6.96L12 12.01l8.73-5.05M12 22.08V12', fill: 'none', stroke: 'currentColor', 'stroke-width': 2, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }],
  ],
  settings: [
    ['circle', { cx: 12, cy: 12, r: 3, fill: 'none', stroke: 'currentColor', 'stroke-width': 2 }],
    ['path', { d: 'M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h.08a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v.08a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z', fill: 'none', stroke: 'currentColor', 'stroke-width': 1.8, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }],
  ],
  trash: [
    ['path', { d: 'M3 6h18M8 6V4a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v2M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6M10 11v6M14 11v6', fill: 'none', stroke: 'currentColor', 'stroke-width': 2, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }],
  ],
  edit: [
    ['path', { d: 'M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7', fill: 'none', stroke: 'currentColor', 'stroke-width': 2, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }],
    ['path', { d: 'M18.5 2.5a2.12 2.12 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z', fill: 'none', stroke: 'currentColor', 'stroke-width': 2, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }],
  ],
  refresh: [
    ['path', { d: 'M21 4v6h-6M3 20v-6h6', fill: 'none', stroke: 'currentColor', 'stroke-width': 2, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }],
    ['path', { d: 'M20.49 15A9 9 0 1 1 21 10', fill: 'none', stroke: 'currentColor', 'stroke-width': 2, 'stroke-linecap': 'round' }],
  ],
  menu: [
    ['path', { d: 'M3 6h18M3 12h18M3 18h18', stroke: 'currentColor', 'stroke-width': 2, 'stroke-linecap': 'round' }],
  ],
  'more-vertical': [
    ['circle', { cx: 12, cy: 5, r: 1.5, fill: 'currentColor' }],
    ['circle', { cx: 12, cy: 12, r: 1.5, fill: 'currentColor' }],
    ['circle', { cx: 12, cy: 19, r: 1.5, fill: 'currentColor' }],
  ],
  'more-horizontal': [
    ['circle', { cx: 5, cy: 12, r: 1.5, fill: 'currentColor' }],
    ['circle', { cx: 12, cy: 12, r: 1.5, fill: 'currentColor' }],
    ['circle', { cx: 19, cy: 12, r: 1.5, fill: 'currentColor' }],
  ],
  star: [
    ['path', { d: 'M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z', fill: 'none', stroke: 'currentColor', 'stroke-width': 2, 'stroke-linejoin': 'round' }],
  ],
  home: [
    ['path', { d: 'M3 10.5L12 3l9 7.5V20a1 1 0 0 1-1 1h-5v-6H9v6H4a1 1 0 0 1-1-1v-9.5z', fill: 'none', stroke: 'currentColor', 'stroke-width': 2, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }],
  ],
  bell: [
    ['path', { d: 'M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9M13.73 21a2 2 0 0 1-3.46 0', fill: 'none', stroke: 'currentColor', 'stroke-width': 2, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }],
  ],
  person: [
    ['circle', { cx: 12, cy: 8, r: 4, fill: 'none', stroke: 'currentColor', 'stroke-width': 2 }],
    ['path', { d: 'M4 20c0-3.5 3.6-6 8-6s8 2.5 8 6', fill: 'none', stroke: 'currentColor', 'stroke-width': 2, 'stroke-linecap': 'round' }],
  ],
  save: [
    ['path', { d: 'M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2z', fill: 'none', stroke: 'currentColor', 'stroke-width': 2, 'stroke-linejoin': 'round' }],
    ['path', { d: 'M17 21v-8H7v8M7 3v5h8', fill: 'none', stroke: 'currentColor', 'stroke-width': 2, 'stroke-linecap': 'round' }],
  ],
  filter: [
    ['path', { d: 'M22 3H2l8 9.46V19l4 2v-8.54L22 3z', fill: 'none', stroke: 'currentColor', 'stroke-width': 2, 'stroke-linejoin': 'round' }],
  ],
  globe: [
    ['circle', { cx: 12, cy: 12, r: 9, fill: 'none', stroke: 'currentColor', 'stroke-width': 2 }],
    ['path', { d: 'M3 12h18M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18', fill: 'none', stroke: 'currentColor', 'stroke-width': 1.8 }],
  ],
  code: [
    ['path', { d: 'M16 18l6-6-6-6M8 6l-6 6 6 6', fill: 'none', stroke: 'currentColor', 'stroke-width': 2, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }],
  ],
  shield: [
    ['path', { d: 'M12 2l8 4v6c0 5.25-3.4 9.74-8 11-4.6-1.26-8-5.75-8-11V6l8-4z', fill: 'none', stroke: 'currentColor', 'stroke-width': 2, 'stroke-linejoin': 'round' }],
  ],
  copy: [
    ['rect', { x: 9, y: 9, width: 13, height: 13, rx: 2, fill: 'none', stroke: 'currentColor', 'stroke-width': 2 }],
    ['path', { d: 'M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1', fill: 'none', stroke: 'currentColor', 'stroke-width': 2 }],
  ],
  'external-link': [
    ['path', { d: 'M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6M15 3h6v6M10 14L21 3', fill: 'none', stroke: 'currentColor', 'stroke-width': 2, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }],
  ],
  calendar: [
    ['rect', { x: 3, y: 4, width: 18, height: 18, rx: 2, fill: 'none', stroke: 'currentColor', 'stroke-width': 2 }],
    ['path', { d: 'M16 2v4M8 2v4M3 10h18', stroke: 'currentColor', 'stroke-width': 2, 'stroke-linecap': 'round' }],
  ],
  clock: [
    ['circle', { cx: 12, cy: 12, r: 9, fill: 'none', stroke: 'currentColor', 'stroke-width': 2 }],
    ['path', { d: 'M12 7v5l3.5 2', fill: 'none', stroke: 'currentColor', 'stroke-width': 2, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }],
  ],
  upload: [
    ['path', { d: 'M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4', fill: 'none', stroke: 'currentColor', 'stroke-width': 2, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }],
    ['path', { d: 'M17 8l-5-5-5 5M12 3v12', fill: 'none', stroke: 'currentColor', 'stroke-width': 2, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }],
  ],
  file: [
    ['path', { d: 'M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z', fill: 'none', stroke: 'currentColor', 'stroke-width': 2, 'stroke-linejoin': 'round' }],
    ['path', { d: 'M14 2v6h6', fill: 'none', stroke: 'currentColor', 'stroke-width': 2, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }],
  ],
  folder: [
    ['path', { d: 'M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z', fill: 'none', stroke: 'currentColor', 'stroke-width': 2, 'stroke-linejoin': 'round' }],
  ],
  terminal: [
    ['path', { d: 'M4 17l6-6-6-6M12 19h8', fill: 'none', stroke: 'currentColor', 'stroke-width': 2, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }],
  ],
  book: [
    ['path', { d: 'M4 19.5A2.5 2.5 0 0 1 6.5 17H20', fill: 'none', stroke: 'currentColor', 'stroke-width': 2, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }],
    ['path', { d: 'M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z', fill: 'none', stroke: 'currentColor', 'stroke-width': 2, 'stroke-linejoin': 'round' }],
  ],
  database: [
    ['ellipse', { cx: 12, cy: 5, rx: 9, ry: 3, fill: 'none', stroke: 'currentColor', 'stroke-width': 2 }],
    ['path', { d: 'M21 12c0 1.66-4 3-9 3s-9-1.34-9-3', fill: 'none', stroke: 'currentColor', 'stroke-width': 2 }],
    ['path', { d: 'M3 5v14c0 1.66 4 3 9 3s9-1.34 9-3V5', fill: 'none', stroke: 'currentColor', 'stroke-width': 2 }],
  ],
  server: [
    ['rect', { x: 2, y: 2, width: 20, height: 8, rx: 2, fill: 'none', stroke: 'currentColor', 'stroke-width': 2 }],
    ['rect', { x: 2, y: 14, width: 20, height: 8, rx: 2, fill: 'none', stroke: 'currentColor', 'stroke-width': 2 }],
    ['circle', { cx: 6, cy: 6, r: 1, fill: 'currentColor' }],
    ['circle', { cx: 6, cy: 18, r: 1, fill: 'currentColor' }],
  ],
  zap: [
    ['path', { d: 'M13 2L3 14h9l-1 8 10-12h-9l1-8z', fill: 'none', stroke: 'currentColor', 'stroke-width': 2, 'stroke-linejoin': 'round' }],
  ],
  keyboard: [
    ['rect', { x: 2, y: 5, width: 20, height: 14, rx: 2, fill: 'none', stroke: 'currentColor', 'stroke-width': 2 }],
    ['path', { d: 'M6 9h.01M10 9h.01M14 9h.01M18 9h.01M6 13h.01M10 13h.01M14 13h.01M18 13h.01M8 16h8', stroke: 'currentColor', 'stroke-width': 2, 'stroke-linecap': 'round' }],
  ],
  palette: [
    ['path', { d: 'M12 2a10 10 0 0 0 0 20h1.5a2.5 2.5 0 0 0 0-5h-.5a2 2 0 0 1 0-4h2a6 6 0 0 0 6-6A9 9 0 0 0 12 2z', fill: 'none', stroke: 'currentColor', 'stroke-width': 2, 'stroke-linejoin': 'round' }],
    ['circle', { cx: 7.5, cy: 10.5, r: 1, fill: 'currentColor' }],
    ['circle', { cx: 10.5, cy: 7.5, r: 1, fill: 'currentColor' }],
    ['circle', { cx: 14.5, cy: 7.5, r: 1, fill: 'currentColor' }],
    ['circle', { cx: 17, cy: 10.5, r: 1, fill: 'currentColor' }],
  ],
});

export const RC_ICON_NAMES = Object.freeze(Object.keys(ICON_SHAPES));

/**
 * Resolve an icon name to its SVG shape primitives (supports aliases and `-outline` suffix).
 * @param {string} name
 */
function resolveIconShapes(name) {
  const raw = String(name || '').trim().toLowerCase();
  const mapped = ICON_ALIASES[raw] ?? raw;
  if (ICON_SHAPES[mapped]) return ICON_SHAPES[mapped];
  if (typeof mapped === 'string' && mapped.endsWith('-outline')) {
    const base = mapped.slice(0, -'-outline'.length);
    const baseMapped = ICON_ALIASES[base] ?? base;
    if (ICON_SHAPES[baseMapped]) return ICON_SHAPES[baseMapped];
  }
  return /** @type {Array<[string, Record<string, string | number>]>} */ ([
    ['circle', { cx: 12, cy: 12, r: 4, fill: 'currentColor' }],
  ]);
}

/** @type {Record<string, string>} */
const ICON_SIZE_MAP = Object.assign(Object.create(null), {
  sm: '16px',
  md: '20px',
  lg: '24px',
});

const SAFE_ICON_DIM_RE =
  /^(?:\d+(?:\.\d+)?(?:px|rem|em|%|ch|ex|vw|vh|vmin|vmax|cm|mm|in|pt|pc)|0|var\(--[a-zA-Z0-9_-]+\))$/i;

/**
 * Validate and normalize an `RcIcon` `size` value to prevent CSS declaration injection.
 * @param {any} size
 * @returns {string | null}
 */
function resolveIconDimension(size) {
  const raw = unwrap(size);
  if (raw === undefined || raw === null || raw === '') return null;
  if (typeof raw === 'number') {
    return Number.isFinite(raw) && raw >= 0 ? `${raw}px` : null;
  }
  const str = String(raw).trim();
  if (!str) return null;
  if (ICON_SIZE_MAP[str]) return ICON_SIZE_MAP[str];
  if (/^\d+(?:\.\d+)?$/.test(str)) return `${str}px`;
  if (SAFE_ICON_DIM_RE.test(str)) return str;
  return null;
}

const ICON_STATUSES = new Set(['primary', 'secondary', 'success', 'warning', 'danger', 'info']);

/**
 * `<rc-icon>` — 1:1 Resolve Components icon backed by zero-dep inline SVGs.
 * @param {{
 *   name: string,
 *   status?: 'basic' | 'primary' | 'secondary' | 'success' | 'warning' | 'danger' | 'info',
 *   size?: 'sm' | 'md' | 'lg' | number | string,
 *   class?: string,
 *   className?: string,
 *   style?: any,
 *   [key: string]: any
 * }} [props]
 */
export function RcIcon(props = { name: '' }) {
  const {
    name = '',
    status = 'basic',
    size,
    class: cls,
    className,
    style,
    ...rest
  } = props;

  const resolvedName = String(unwrap(name) || '');
  const resolvedStatus = String(unwrap(status) || 'basic');
  const shapes = resolveIconShapes(resolvedName);

  let mergedStyle = style;
  const dim = resolveIconDimension(size);
  if (dim !== null) {
    if (typeof style === 'string') {
      mergedStyle = `width:${dim};height:${dim};${style}`;
    } else {
      mergedStyle = { width: dim, height: dim, ...(style && typeof style === 'object' ? style : {}) };
    }
  }

  const hasAccessibleName = Boolean(rest['aria-label'] || rest['aria-labelledby']);

  return h(
    'rc-icon',
    {
      ...rest,
      role: rest.role ?? (hasAccessibleName ? 'img' : undefined),
      'data-icon': resolvedName || undefined,
      'aria-hidden': rest['aria-hidden'] ?? (hasAccessibleName ? undefined : 'true'),
      style: mergedStyle,
      class: cx(
        'rc-icon',
        ICON_STATUSES.has(resolvedStatus) && `rc-icon-${resolvedStatus}`,
        cls,
        className,
      ),
    },
    h(
      'svg',
      {
        xmlns: 'http://www.w3.org/2000/svg',
        viewBox: '0 0 24 24',
        fill: 'none',
        'aria-hidden': 'true',
      },
      ...shapes.map(([tag, attrs]) => h(tag, attrs)),
    ),
  );
}
