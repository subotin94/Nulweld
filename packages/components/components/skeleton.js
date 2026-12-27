// @ts-check
/**
 * @nulweld/components — `NcSkeleton` (`<nc-skeleton>`).
 * Animated loading placeholders supporting text lines, circle, rectangular, and card presets,
 * plus optional `loading={false}` passthrough wrapping real content.
 */

import { h, Fragment } from '../../core/index.js';
import { cx, unwrap, toChildren, sanitizeCssLength } from './shared.js';

const VARIANTS = new Set(['text', 'circle', 'rect', 'card']);

/**
 * `<nc-skeleton>` — Accessible loading shimmer placeholder.
 *
 * @param {{
 *   variant?: 'text' | 'circle' | 'rect' | 'card',
 *   width?: number | string,
 *   height?: number | string,
 *   lines?: number,
 *   animated?: boolean,
 *   loading?: boolean | { value: boolean, peek: () => boolean },
 *   ariaLabel?: string,
 *   children?: any,
 *   class?: string,
 *   className?: string,
 *   [key: string]: any
 * }} [props]
 */
export function NcSkeleton(props = {}) {
  const {
    variant = 'text',
    width,
    height,
    lines,
    animated = true,
    loading = true,
    ariaLabel = 'Loading content...',
    children,
    class: cls,
    className,
    style,
    ...rest
  } = props;

  const isLoading = Boolean(unwrap(loading));
  if (!isLoading) {
    const kids = toChildren(children);
    return kids.length === 1 ? kids[0] : h(Fragment, null, ...kids);
  }

  const resolvedVariant = VARIANTS.has(String(unwrap(variant))) ? String(unwrap(variant)) : 'text';
  const safeW = sanitizeCssLength(unwrap(width));
  const safeH = sanitizeCssLength(unwrap(height));
  const animCls = Boolean(unwrap(animated)) ? 'nc-skeleton-animated' : '';
  const lineCount =
    typeof lines === 'number' && Number.isFinite(lines) && lines >= 1
      ? Math.min(20, Math.floor(lines))
      : resolvedVariant === 'card'
        ? 3
        : 1;

  /** @type {Record<string, string>} */
  const dimStyle = {};
  if (safeW) dimStyle.width = safeW;
  if (safeH) dimStyle.height = safeH;

  let content;
  if (resolvedVariant === 'card') {
    content = h(
      'div',
      { class: 'nc-skeleton-card', style: Object.keys(dimStyle).length ? dimStyle : undefined },
      h(
        'div',
        { class: 'nc-skeleton-card-head' },
        h('span', { class: cx('nc-skeleton-block', 'nc-skeleton-circle', animCls) }),
        h(
          'div',
          { class: 'nc-skeleton-card-meta' },
          h('span', { class: cx('nc-skeleton-block', 'nc-skeleton-text', animCls), style: { width: '55%' } }),
          h('span', { class: cx('nc-skeleton-block', 'nc-skeleton-text', animCls), style: { width: '35%' } }),
        ),
      ),
      h(
        'div',
        { class: 'nc-skeleton-group' },
        ...Array.from({ length: lineCount }, (_, idx) =>
          h('span', {
            key: idx,
            class: cx(
              'nc-skeleton-block',
              'nc-skeleton-text',
              idx === lineCount - 1 && lineCount > 1 && 'nc-skeleton-text-short',
              animCls,
            ),
          }),
        ),
      ),
    );
  } else if (resolvedVariant === 'text' && lineCount > 1) {
    content = h(
      'div',
      { class: 'nc-skeleton-group', style: safeW ? { width: safeW } : undefined },
      ...Array.from({ length: lineCount }, (_, idx) =>
        h('span', {
          key: idx,
          class: cx(
            'nc-skeleton-block',
            'nc-skeleton-text',
            idx === lineCount - 1 && 'nc-skeleton-text-short',
            animCls,
          ),
          style: safeH ? { height: safeH } : undefined,
        }),
      ),
    );
  } else {
    content = h('span', {
      class: cx('nc-skeleton-block', `nc-skeleton-${resolvedVariant}`, animCls),
      style: Object.keys(dimStyle).length ? dimStyle : undefined,
    });
  }

  const isBlockHost = resolvedVariant !== 'circle';

  return h(
    'nc-skeleton',
    {
      ...rest,
      role: 'status',
      'aria-busy': 'true',
      'aria-live': 'polite',
      'aria-label': ariaLabel,
      style,
      class: cx('nc-skeleton', isBlockHost && 'nc-skeleton-block-host', cls, className),
    },
    content,
  );
}
