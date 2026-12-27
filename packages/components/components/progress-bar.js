// @ts-check
/**
 * `<nc-progress-bar>` — Nulweld Components linear & circular progress indicator.
 */

import { h } from '../../core/index.js';
import { cx, unwrap } from './shared.js';

/**
 * Maps a 0-100 production completion percentage to the 4-tier Resolve status color.
 * @param {number} value
 * @returns {'danger' | 'warning' | 'primary' | 'success'}
 */
export function getProductionProgressStatus(value) {
  const clamped = Math.min(100, Math.max(0, Math.round(Number(value) || 0)));
  if (clamped <= 33) return 'danger';
  if (clamped <= 66) return 'warning';
  if (clamped < 100) return 'primary';
  return 'success';
}

/**
 * `<nc-progress-bar>` — Nulweld Components linear & circular progress indicator.
 *
 * @param {{
 *   value?: number,
 *   status?: 'primary' | 'info' | 'success' | 'warning' | 'danger',
 *   variant?: 'linear' | 'circular',
 *   size?: 'sm' | 'md' | 'lg',
 *   showValue?: boolean,
 *   indeterminate?: boolean,
 *   striped?: boolean,
 *   label?: any,
 *   class?: string,
 *   className?: string,
 *   [key: string]: any
 * }} [props]
 */
export function NcProgressBar(props = {}) {
  const {
    value = 0,
    status = 'primary',
    variant = 'linear',
    size = 'md',
    showValue = true,
    indeterminate = false,
    striped = false,
    label = '',
    'aria-label': ariaLabelProp,
    class: cls,
    className,
    ...rest
  } = props;

  const rawVal = Number(unwrap(value));
  const clamped = Number.isFinite(rawVal) ? Math.min(100, Math.max(0, rawVal)) : 0;
  const isIndeterminate = Boolean(unwrap(indeterminate));
  const isCircular = variant === 'circular';
  const resolvedLabel = unwrap(label);
  const hasLabel =
    resolvedLabel !== undefined &&
    resolvedLabel !== null &&
    resolvedLabel !== false &&
    resolvedLabel !== '';
  const showLinearValue = !isIndeterminate && Boolean(showValue);
  const resolvedAriaLabel =
    ariaLabelProp ??
    (typeof resolvedLabel === 'string' && resolvedLabel.trim() ? resolvedLabel : undefined);

  return h(
    'nc-progress-bar',
    rest,
    h(
      'div',
      {
        role: 'progressbar',
        'aria-valuenow': isIndeterminate ? undefined : clamped,
        'aria-valuemin': 0,
        'aria-valuemax': 100,
        'aria-label': resolvedAriaLabel,
        'aria-valuetext': isIndeterminate ? 'Loading' : `${clamped}%`,
        class: cx(
          'nc-progress-bar',
          isCircular && 'nc-progress-bar-circular',
          isCircular && `nc-progress-bar-circular-${size}`,
          `nc-progress-bar-${status}`,
          isIndeterminate && 'nc-progress-bar-indeterminate',
          striped && 'nc-progress-bar-striped',
          !isCircular && `nc-progress-bar-${size}`,
          cls,
          className,
        ),
      },
      isCircular
        ? [
            h(
              'div',
              { class: 'nc-progress-bar-ring-wrap' },
              h(
                'svg',
                { class: 'nc-progress-bar-ring', viewBox: '0 0 36 36', 'aria-hidden': 'true' },
                h('circle', {
                  class: 'nc-progress-bar-ring-track',
                  cx: 18,
                  cy: 18,
                  r: 15.9155,
                  fill: 'none',
                  'stroke-width': 3.2,
                }),
                h('circle', {
                  class: 'nc-progress-bar-ring-fill',
                  cx: 18,
                  cy: 18,
                  r: 15.9155,
                  fill: 'none',
                  'stroke-width': 3.2,
                  'stroke-dasharray': '100 100',
                  style: { strokeDashoffset: isIndeterminate ? 65 : 100 - clamped },
                }),
              ),
              showValue && !isIndeterminate
                ? h('span', { class: 'nc-progress-bar-ring-text' }, `${clamped}%`)
                : null,
            ),
            hasLabel ? h('span', { class: 'nc-progress-bar-circular-label' }, resolvedLabel) : null,
          ]
        : [
            hasLabel || showLinearValue
              ? h(
                  'div',
                  { class: 'nc-progress-bar-label' },
                  h('span', null, hasLabel ? resolvedLabel : ''),
                  showLinearValue ? h('span', null, `${clamped}%`) : null,
                )
              : null,
            h(
              'div',
              { class: 'nc-progress-bar-track' },
              h('div', {
                class: 'nc-progress-bar-fill',
                style: isIndeterminate ? undefined : { width: `${clamped}%` },
              }),
            ),
          ],
    ),
  );
}
