// @ts-check
/**
 * `<button rcButton>` — 1:1 Resolve Components button.
 */

import { h } from '../../core/index.js';
import { cx, unwrap, toChildren } from './shared.js';

const ALLOWED_BUTTON_TAGS = new Set(['button', 'a']);

/**
 * `<button rcButton>` — 1:1 Resolve Components button supporting filled/outline/ghost
 * variants, all 6 semantic statuses, sm/md/lg sizes, `iconOnly`, and `loading`.
 *
 * @param {{
 *   variant?: 'filled' | 'outline' | 'ghost',
 *   status?: 'primary' | 'secondary' | 'danger' | 'info' | 'success' | 'warning',
 *   size?: 'sm' | 'md' | 'lg',
 *   disabled?: boolean,
 *   iconOnly?: boolean,
 *   loading?: boolean,
 *   type?: 'button' | 'submit' | 'reset',
 *   as?: 'button' | 'a',
 *   href?: string,
 *   onClick?: (event: MouseEvent) => void,
 *   children?: any,
 *   class?: string,
 *   className?: string,
 *   [key: string]: any
 * }} [props]
 */
export function RcButton(props = {}) {
  const {
    variant = 'filled',
    status = 'primary',
    size = 'md',
    disabled = false,
    iconOnly = false,
    loading = false,
    type = 'button',
    as,
    href,
    onClick,
    children,
    class: cls,
    className,
    ...rest
  } = props;

  const isLoading = Boolean(unwrap(loading));
  const isDisabled = Boolean(unwrap(disabled));
  const isBlocked = isDisabled || isLoading;
  const tag = as && ALLOWED_BUTTON_TAGS.has(as) ? as : href ? 'a' : 'button';

  /** @param {any} e */
  const handleClick = (e) => {
    if (isBlocked) {
      if (e && typeof e.preventDefault === 'function') e.preventDefault();
      return;
    }
    if (typeof onClick === 'function') onClick(e);
  };

  return h(
    tag,
    {
      ...rest,
      rcButton: '',
      ...(tag === 'button'
        ? { type, disabled: isBlocked }
        : isBlocked
          ? { href: undefined, tabindex: -1 }
          : { href }),
      'aria-busy': isLoading ? 'true' : undefined,
      'aria-disabled': isDisabled || (tag !== 'button' && isBlocked) ? 'true' : undefined,
      class: cx(
        'rc-button',
        `rc-button-${variant}`,
        `rc-button-${status}`,
        `rc-button-${size}`,
        iconOnly && 'rc-button-icon-only',
        isLoading && 'rc-button-loading',
        cls,
        className,
      ),
      onClick: onClick || isBlocked ? handleClick : undefined,
    },
    isLoading ? h('span', { class: 'rc-button-spinner', 'aria-hidden': 'true' }) : null,
    ...toChildren(children),
  );
}
