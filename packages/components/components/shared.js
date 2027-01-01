// @ts-check
/**
 * @nulweld/components — Shared internal utilities for modular Nulweld Components.
 * Zero external dependencies; browser-safe (no `node:*` imports).
 */

import { h, Fragment, createContext, createId } from '../../core/index.js';

/**
 * Joins truthy class names cleanly.
 * @param {...any} parts
 * @returns {string}
 */
export function cx(...parts) {
  return parts.filter((p) => typeof p === 'string' && p.trim().length > 0).join(' ');
}

/**
 * Unwraps a Nulweld Signal if passed directly as a prop value.
 * @template T
 * @param {T | { value: T, peek: () => T }} val
 * @returns {T}
 */
export function unwrap(val) {
  if (val && typeof val === 'object' && 'value' in val && typeof val.peek === 'function') {
    return val.value;
  }
  return /** @type {T} */ (val);
}

/**
 * Returns true if `val` is a Nulweld Signal.
 * @param {any} val
 * @returns {boolean}
 */
export function isSignalLike(val) {
  return Boolean(val && typeof val === 'object' && 'value' in val && typeof val.peek === 'function');
}

/**
 * Flattens children prop into an array suitable for spreading into `h(...)`.
 * @param {any} children
 * @returns {any[]}
 */
export function toChildren(children) {
  if (children === undefined || children === null || children === false) return [];
  return Array.isArray(children) ? children.flat(Infinity) : [children];
}

/**
 * Flattens children and drops null, undefined, and boolean placeholders from conditional JSX.
 * @param {any} children
 * @returns {any[]}
 */
export function toRenderableChildren(children) {
  return toChildren(children).filter((c) => c !== null && c !== undefined && typeof c !== 'boolean');
}

/**
 * Loose equality helper supporting both string and numeric option values.
 * @param {any} a
 * @param {any} b
 * @returns {boolean}
 */
export function valuesEqual(a, b) {
  if (a === b) return true;
  if (a === null || a === undefined || b === null || b === undefined) return false;
  return String(a) === String(b);
}

let uiInstanceUid = 0;

/**
 * Generates an instance-unique DOM id prefix for ARIA relationships.
 * Prefer `createUiId(prefix)` inside Class Component field initializers/constructors for SSR/hydration determinism.
 * @param {string} prefix
 * @returns {string}
 */
export function nextInstanceId(prefix) {
  return `${prefix}-${++uiInstanceUid}`;
}

/**
 * Generates a hydration-deterministic DOM id prefix backed by `@nulweld/web` `createId()`.
 * @param {string} prefix
 * @returns {string}
 */
export function createUiId(prefix) {
  const clean = createId().replace(/[^a-zA-Z0-9_-]/g, '');
  return `${prefix}-${clean}`;
}

/** Strict allowlist for safe CSS length/dimension values. */
export const SAFE_CSS_LENGTH_RE =
  /^(?:\d+(?:\.\d+)?(?:px|rem|em|%|ch|ex|vw|vh|dvh|svh|lvh|vmin|vmax|cm|mm|in|pt|pc)|0|auto|fit-content|min-content|max-content|var\(--[a-zA-Z0-9_-]+\))$/i;

/**
 * Normalize a numeric or CSS length string against `SAFE_CSS_LENGTH_RE`.
 * @param {number | string | undefined} val
 * @param {{ allowZero?: boolean }} [opts]
 * @returns {string | undefined}
 */
export function sanitizeCssLength(val, opts = {}) {
  const allowZero = opts.allowZero !== false;
  if (typeof val === 'number' && Number.isFinite(val)) {
    if (allowZero ? val >= 0 : val > 0) return `${val}px`;
    return undefined;
  }
  if (typeof val === 'string') {
    const trimmed = val.trim();
    if (!trimmed) return undefined;
    if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
      const n = Number(trimmed);
      return (allowZero ? n >= 0 : n > 0) ? `${trimmed}px` : undefined;
    }
    if (SAFE_CSS_LENGTH_RE.test(trimmed)) {
      if (!allowZero && /^0(?:\.0+)?(?:[a-z%]+)?$/i.test(trimmed)) return undefined;
      return trimmed;
    }
  }
  return undefined;
}

/**
 * Clone a Nulweld VNode with merged props while preserving key, ref, and children.
 * @param {any} vnode
 * @param {Record<string, any>} extraProps
 */
export function cloneVNodeWithProps(vnode, extraProps) {
  if (!vnode || typeof vnode !== 'object' || !vnode.type) return vnode;
  const nextProps = { ...(vnode.props || {}), ...extraProps };
  if (vnode.key !== null && vnode.key !== undefined && nextProps.key === undefined) {
    nextProps.key = vnode.key;
  }
  if (vnode.ref !== null && vnode.ref !== undefined && nextProps.ref === undefined) {
    nextProps.ref = vnode.ref;
  }
  if (nextProps.children === undefined && Array.isArray(vnode.children) && vnode.children.length > 0) {
    nextProps.children = vnode.children;
  }
  return h(vnode.type, nextProps);
}

/**
 * Computes viewport-anchored `position: fixed` coordinates for dropdown/menu/datepicker/popover overlays
 * so they escape `overflow: hidden` / scrollable `<nc-card>` and `<dialog>` containers without clipping
 * past any viewport edge.
 * Returns `null` in SSR or headless test DOMs without layout geometry.
 *
 * @param {any} anchorEl
 * @param {{ matchWidth?: boolean, align?: 'start' | 'end', minSpace?: number, minWidth?: number, estHeight?: number, preferredSide?: 'bottom' | 'top' | 'left' | 'right' }} [opts]
 * @returns {Record<string, string | number> | null}
 */
export function computeFixedOverlayStyle(anchorEl, opts = {}) {
  if (
    !anchorEl ||
    typeof anchorEl.getBoundingClientRect !== 'function' ||
    typeof window === 'undefined'
  ) {
    return null;
  }
  const rect = anchorEl.getBoundingClientRect();
  if (!rect || (rect.width === 0 && rect.height === 0)) {
    return null;
  }
  const viewportH = window.innerHeight || 800;
  const viewportW = window.innerWidth || 1280;
  const margin = 8;
  const gap = 8;

  if (opts.preferredSide === 'left' || opts.preferredSide === 'right') {
    const panelW =
      typeof opts.minWidth === 'number' && Number.isFinite(opts.minWidth) && opts.minWidth > 0
        ? opts.minWidth
        : 224;
    const panelH =
      typeof opts.estHeight === 'number' && Number.isFinite(opts.estHeight) && opts.estHeight > 0
        ? opts.estHeight
        : 160;
    const spaceLeft = rect.left - margin - gap;
    const spaceRight = viewportW - rect.right - margin - gap;
    const placeLeft =
      opts.preferredSide === 'left'
        ? spaceLeft >= panelW || spaceLeft >= spaceRight
        : spaceRight < panelW && spaceLeft > spaceRight;

    const rawTop = rect.top + rect.height / 2 - panelH / 2;
    const clampedTop = Math.max(margin, Math.min(rawTop, Math.max(margin, viewportH - panelH - margin)));

    if (placeLeft) {
      const rawRight = viewportW - rect.left + gap;
      const clampedRight = Math.max(margin, Math.min(rawRight, Math.max(margin, viewportW - panelW - margin)));
      return {
        position: 'fixed',
        zIndex: 1200,
        top: `${Math.round(clampedTop)}px`,
        bottom: 'auto',
        left: 'auto',
        right: `${Math.round(clampedRight)}px`,
      };
    }

    const rawLeft = rect.right + gap;
    const clampedLeft = Math.max(margin, Math.min(rawLeft, Math.max(margin, viewportW - panelW - margin)));

    return {
      position: 'fixed',
      zIndex: 1200,
      top: `${Math.round(clampedTop)}px`,
      bottom: 'auto',
      left: `${Math.round(clampedLeft)}px`,
      right: 'auto',
    };
  }

  const spaceBelow = viewportH - rect.bottom;
  const spaceAbove = rect.top;
  const minSpace = opts.minSpace ?? 200;
  const openAbove =
    opts.preferredSide === 'top'
      ? spaceAbove >= minSpace || spaceAbove >= spaceBelow
      : spaceBelow < minSpace && spaceAbove > spaceBelow;

  /** @type {Record<string, string | number>} */
  const pos = {
    position: 'fixed',
    zIndex: 1200,
    ...(openAbove
      ? { bottom: `${Math.max(4, viewportH - rect.top + 4)}px`, top: 'auto' }
      : { top: `${Math.max(4, rect.bottom + 4)}px`, bottom: 'auto' }),
  };

  if (opts.matchWidth) {
    pos.left = `${Math.max(4, rect.left)}px`;
    pos.width = `${rect.width}px`;
    pos.right = 'auto';
  } else if (opts.align === 'end') {
    pos.right = `${Math.max(4, viewportW - rect.right)}px`;
    pos.left = 'auto';
  } else {
    const minW =
      typeof opts.minWidth === 'number' && Number.isFinite(opts.minWidth) && opts.minWidth > 0
        ? opts.minWidth
        : 0;
    const maxLeft = minW > 0 ? Math.max(4, viewportW - minW - 4) : Infinity;
    pos.left = `${Math.max(4, Math.min(rect.left, maxLeft))}px`;
    pos.right = 'auto';
  }

  return pos;
}

/**
 * Walk a DOM subtree and collect element nodes matching `predicate` in document order.
 * Works identically on real browser DOM and lightweight test DOMs.
 * @param {any} root
 * @param {(el: any) => boolean} predicate
 * @param {any[]} [out]
 * @returns {any[]}
 */
export function collectElements(root, predicate, out = []) {
  if (!root || !root.childNodes) return out;
  for (const child of root.childNodes) {
    if (child && child.nodeType === 1) {
      if (predicate(child)) out.push(child);
      collectElements(child, predicate, out);
    }
  }
  return out;
}

/**
 * Scroll the keyboard-active option of an open listbox into view. Arrow/Home/End navigation
 * moved the highlight past the visible part of a long list without scrolling it.
 * @param {any} root
 * @param {string} [activeClass='nc-select-option-active']
 */
export function scrollActiveOptionIntoView(root, activeClass = 'nc-select-option-active') {
  const active = collectElements(root, (el) =>
    String(el.className || '').split(/\s+/).includes(activeClass),
  )[0];
  if (active && typeof active.scrollIntoView === 'function') {
    try {
      active.scrollIntoView({ block: 'nearest' });
    } catch {
      // Older engines without options support: skip rather than jump the page.
    }
  }
}

export const FieldContext = createContext(/** @type {any} */ (null));

/**
 * Inline zero-dep SVGs matching Nulweld Components icons used inside
 * form, overlay, toast, table, and paginator controls.
 * @param {string} name
 * @param {string} [extraClass]
 */
export function renderInlineIcon(name, extraClass) {
  let content;
  switch (name) {
    case 'close':
      content = h('path', {
        d: 'M18 6L6 18M6 6l12 12',
        stroke: 'currentColor',
        'stroke-width': '2',
        'stroke-linecap': 'round',
        'stroke-linejoin': 'round',
        fill: 'none',
      });
      break;
    case 'checkmark-circle-2':
      content = h(
        Fragment,
        null,
        h('circle', { cx: '12', cy: '12', r: '9', stroke: 'currentColor', 'stroke-width': '1.8', fill: 'none' }),
        h('path', {
          d: 'M8.5 12.2L10.9 14.6L15.8 9.6',
          stroke: 'currentColor',
          'stroke-width': '1.8',
          'stroke-linecap': 'round',
          'stroke-linejoin': 'round',
          fill: 'none',
        }),
      );
      break;
    case 'alert-triangle':
      content = h(
        Fragment,
        null,
        h('path', {
          d: 'M12 3.5L21 19.5H3L12 3.5Z',
          stroke: 'currentColor',
          'stroke-width': '1.8',
          'stroke-linejoin': 'round',
          fill: 'none',
        }),
        h('path', { d: 'M12 9.5V13.8', stroke: 'currentColor', 'stroke-width': '1.8', 'stroke-linecap': 'round' }),
        h('circle', { cx: '12', cy: '16.8', r: '1', fill: 'currentColor' }),
      );
      break;
    case 'alert-circle':
      content = h(
        Fragment,
        null,
        h('circle', { cx: '12', cy: '12', r: '9', stroke: 'currentColor', 'stroke-width': '1.8', fill: 'none' }),
        h('path', { d: 'M12 8V12.8', stroke: 'currentColor', 'stroke-width': '1.8', 'stroke-linecap': 'round' }),
        h('circle', { cx: '12', cy: '16', r: '1', fill: 'currentColor' }),
      );
      break;
    case 'chevron-left':
      content = h('path', {
        d: 'M14.5 6.5L9 12L14.5 17.5',
        stroke: 'currentColor',
        'stroke-width': '2',
        'stroke-linecap': 'round',
        'stroke-linejoin': 'round',
        fill: 'none',
      });
      break;
    case 'chevron-right':
      content = h('path', {
        d: 'M9.5 6.5L15 12L9.5 17.5',
        stroke: 'currentColor',
        'stroke-width': '2',
        'stroke-linecap': 'round',
        'stroke-linejoin': 'round',
        fill: 'none',
      });
      break;
    case 'arrowhead-left':
      content = h('path', {
        d: 'M12.5 6.5L7 12L12.5 17.5M17.5 6.5L12 12L17.5 17.5',
        stroke: 'currentColor',
        'stroke-width': '2',
        'stroke-linecap': 'round',
        'stroke-linejoin': 'round',
        fill: 'none',
      });
      break;
    case 'arrowhead-right':
      content = h('path', {
        d: 'M6.5 6.5L12 12L6.5 17.5M11.5 6.5L17 12L11.5 17.5',
        stroke: 'currentColor',
        'stroke-width': '2',
        'stroke-linecap': 'round',
        'stroke-linejoin': 'round',
        fill: 'none',
      });
      break;
    case 'info':
    default:
      content = h(
        Fragment,
        null,
        h('circle', { cx: '12', cy: '12', r: '9', stroke: 'currentColor', 'stroke-width': '1.8', fill: 'none' }),
        h('path', { d: 'M12 11.2V16', stroke: 'currentColor', 'stroke-width': '1.8', 'stroke-linecap': 'round' }),
        h('circle', { cx: '12', cy: '8.2', r: '1', fill: 'currentColor' }),
      );
      break;
  }

  return h(
    'nc-icon',
    { class: cx('nc-icon', extraClass), 'aria-hidden': 'true' },
    h(
      'svg',
      {
        xmlns: 'http://www.w3.org/2000/svg',
        viewBox: '0 0 24 24',
        width: '1em',
        height: '1em',
        fill: 'currentColor',
        'aria-hidden': 'true',
      },
      content,
    ),
  );
}
