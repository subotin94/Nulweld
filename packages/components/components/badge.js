// @ts-check
/**
 * `<nc-badge>` — Nulweld Components inline status badge.
 */

import { h } from '../../core/index.js';
import { cx, unwrap, toChildren } from './shared.js';

const BADGE_STATUSES = new Set(['default', 'primary', 'success', 'warning', 'danger', 'info', 'secondary']);
const BADGE_SIZES = new Set(['sm', 'md']);

/**
 * `<nc-badge>` — Nulweld Components inline status badge.
 *
 * @param {{
 *   status?: 'default' | 'primary' | 'success' | 'warning' | 'danger' | 'info' | 'secondary',
 *   variant?: 'filled' | 'outline' | string,
 *   size?: 'sm' | 'md',
 *   children?: any,
 *   class?: string,
 *   className?: string,
 *   [key: string]: any
 * }} [props]
 */
export function NcBadge(props = {}) {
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
    'nc-badge',
    rest,
    h(
      'span',
      {
        class: cx(
          'nc-badge',
          `nc-badge-${resolvedStatus}`,
          `nc-badge-${resolvedSize}`,
          isOutline && 'nc-badge-outline',
          cls,
          className,
        ),
      },
      ...toChildren(children),
    ),
  );
}
