// @ts-check
/**
 * @nulweld/components — `NcDivider` (`<nc-divider>`).
 * Token-styled horizontal or vertical separator with optional aligned label.
 */

import { h } from '../../core/index.js';
import { cx, unwrap, toRenderableChildren } from './shared.js';

const VARIANTS = new Set(['solid', 'dashed', 'dotted']);
const ALIGNS = new Set(['start', 'center', 'end']);
const SPACINGS = new Set(['sm', 'md', 'lg']);

/**
 * `<nc-divider>` — Accessible horizontal or vertical content separator.
 *
 * @param {{
 *   orientation?: 'horizontal' | 'vertical',
 *   variant?: 'solid' | 'dashed' | 'dotted',
 *   label?: any,
 *   labelAlign?: 'start' | 'center' | 'end',
 *   spacing?: 'sm' | 'md' | 'lg',
 *   children?: any,
 *   class?: string,
 *   className?: string,
 *   [key: string]: any
 * }} [props]
 */
export function NcDivider(props = {}) {
  const {
    orientation = 'horizontal',
    variant = 'solid',
    label,
    labelAlign = 'center',
    spacing = 'md',
    children,
    class: cls,
    className,
    ...rest
  } = props;

  const isVertical = String(unwrap(orientation)) === 'vertical';
  const resolvedVariant = VARIANTS.has(String(unwrap(variant))) ? String(unwrap(variant)) : 'solid';
  const resolvedAlign = ALIGNS.has(String(unwrap(labelAlign))) ? String(unwrap(labelAlign)) : 'center';
  const resolvedSpacing = SPACINGS.has(String(unwrap(spacing))) ? String(unwrap(spacing)) : 'md';

  const childNodes = toRenderableChildren(children);
  const labelNode = label !== undefined && label !== null && label !== false && label !== ''
    ? label
    : childNodes.length > 0
      ? childNodes
      : null;

  return h(
    'nc-divider',
    {
      ...rest,
      role: 'separator',
      'aria-orientation': isVertical ? 'vertical' : 'horizontal',
      class: cx(
        'nc-divider',
        isVertical ? 'nc-divider-vertical' : 'nc-divider-horizontal',
        resolvedVariant !== 'solid' && `nc-divider-${resolvedVariant}`,
        `nc-divider-${resolvedSpacing}`,
        !isVertical && labelNode && `nc-divider-label-${resolvedAlign}`,
        cls,
        className,
      ),
    },
    isVertical
      ? h('span', { class: 'nc-divider-line', 'aria-hidden': 'true' })
      : labelNode
        ? [
            h('span', { class: 'nc-divider-line nc-divider-line-before', 'aria-hidden': 'true' }),
            h('span', { class: 'nc-divider-label' }, labelNode),
            h('span', { class: 'nc-divider-line nc-divider-line-after', 'aria-hidden': 'true' }),
          ]
        : h('span', { class: 'nc-divider-line', 'aria-hidden': 'true' }),
  );
}
