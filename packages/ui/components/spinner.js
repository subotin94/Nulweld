// @ts-check
/**
 * `<rc-spinner>` — 1:1 Resolve Components loading spinner.
 */

import { h } from '../../core/index.js';
import { cx, unwrap } from './shared.js';

/**
 * `<rc-spinner>` — 1:1 Resolve Components loading spinner.
 *
 * @param {{
 *   status?: 'primary' | 'info' | 'success' | 'warning' | 'danger' | 'basic',
 *   size?: 'sm' | 'md' | 'lg',
 *   label?: string,
 *   message?: any,
 *   class?: string,
 *   className?: string,
 *   [key: string]: any
 * }} [props]
 */
export function RcSpinner(props = {}) {
  const {
    status = 'primary',
    size = 'md',
    label,
    message,
    class: cls,
    className,
    ...rest
  } = props;

  const resolvedLabel = unwrap(label);
  const resolvedMessage = unwrap(message);
  const hasMessage =
    resolvedMessage !== undefined &&
    resolvedMessage !== null &&
    resolvedMessage !== false &&
    resolvedMessage !== '';

  const ariaLabel =
    rest['aria-label'] ??
    (typeof resolvedLabel === 'string' && resolvedLabel.trim()
      ? resolvedLabel
      : typeof resolvedMessage === 'string' && resolvedMessage.trim()
        ? resolvedMessage
        : 'Loading');

  return h(
    'rc-spinner',
    {
      ...rest,
      role: 'status',
      'aria-label': ariaLabel,
      'aria-live': 'polite',
      class: cx('rc-spinner', `rc-spinner-${size}`, `rc-spinner-${status}`, cls, className),
    },
    h('span', { class: 'rc-spinner-icon', 'aria-hidden': 'true' }),
    hasMessage ? h('span', { class: 'rc-spinner-message' }, resolvedMessage) : null,
  );
}
