// @ts-check
/**
 * `<nc-spinner>` — Nulweld Components loading spinner.
 */

import { h } from '../../core/index.js';
import { cx, unwrap } from './shared.js';

/**
 * `<nc-spinner>` — Nulweld Components loading spinner.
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
export function NcSpinner(props = {}) {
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
    'nc-spinner',
    {
      ...rest,
      role: 'status',
      'aria-label': ariaLabel,
      'aria-live': 'polite',
      class: cx('nc-spinner', `nc-spinner-${size}`, `nc-spinner-${status}`, cls, className),
    },
    h('span', { class: 'nc-spinner-icon', 'aria-hidden': 'true' }),
    hasMessage ? h('span', { class: 'nc-spinner-message' }, resolvedMessage) : null,
  );
}
