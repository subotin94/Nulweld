// @ts-check
/**
 * `<rc-badge>` — 1:1 Resolve Components inline status badge.
 */

import { h } from '../../core/index.js';
import { cx, unwrap, toChildren } from './shared.js';

const BADGE_STATUSES = new Set(['default', 'primary', 'success', 'warning', 'danger', 'info', 'secondary']);
const BADGE_SIZES = new Set(['sm', 'md']);

/**
 * `<rc-badge>` — 1:1 Resolve Components inline status badge.
 *
 * @param {{
 *   status?: 'default' | 'primary' | 'success' | 'warning' | 'danger' | 'info' | 'secondary',
 *   variant?: 'filled' | 'outline' | string,
 *   size?: 'sm' | 'md' | 'lg',
 *   children?: any,
 *   class?: string,
 *   className?: string,
 *   [key: string]: any
 * }} [props]
 */
export function RcBadge(props = {}) {
  const {
    status,
    variant,
    size = 'md',
    children,
    class: cls,
    className,
    ...rest
  } = props;

  const rawStatus = unwrap(status) ?? (BADGE_STATUSES.has(String(variant)) ? variant : 'default');
  const resolvedStatus = BADGE_STATUSES.has(String(rawStatus)) ? String(rawStatus) : 'default';
  const resolvedSize = BADGE_SIZES.has(String(size)) ? String(size) : 'md';
  const isOutline = variant === 'outline';

  return h(
    'rc-badge',
    rest,
    h(
      'span',
      {
        class: cx(
          'rc-badge',
          `rc-badge-${resolvedStatus}`,
          `rc-badge-${resolvedSize}`,
          isOutline && 'rc-badge-outline',
          cls,
          className,
        ),
      },
      ...toChildren(children),
    ),
  );
}
