// @ts-check
/**
 * `<rc-chip>` — 1:1 Resolve Components interactive tag/filter chip.
 */

import { h } from '../../core/index.js';
import { cx, unwrap, toChildren } from './shared.js';
import { RcIcon } from './icon.js';

const CHIP_STATUSES = new Set(['primary', 'success', 'warning', 'danger', 'info']);

/**
 * `<rc-chip>` — 1:1 Resolve Components interactive tag/filter chip.
 *
 * @param {{
 *   status?: 'default' | 'primary' | 'success' | 'warning' | 'danger' | 'info',
 *   size?: 'sm' | 'md',
 *   icon?: string,
 *   closeable?: boolean,
 *   selected?: boolean,
 *   disabled?: boolean,
 *   onClick?: (event: MouseEvent | KeyboardEvent) => void,
 *   onClose?: (event: MouseEvent) => void,
 *   children?: any,
 *   class?: string,
 *   className?: string,
 *   [key: string]: any
 * }} [props]
 */
export function RcChip(props = {}) {
  const {
    status = 'default',
    size = 'md',
    icon = '',
    closeable = false,
    selected = false,
    disabled = false,
    onClick,
    onClose,
    children,
    class: cls,
    className,
    ...rest
  } = props;

  const isDisabled = Boolean(unwrap(disabled));
  const isSelected = Boolean(unwrap(selected));
  const isClickable = typeof onClick === 'function';

  /** @param {any} e */
  const handleHostClick = (e) => {
    if (isDisabled || !isClickable) return;
    if (e?.target && typeof e.target.closest === 'function' && e.target.closest('.rc-chip-close')) {
      return;
    }
    onClick(e);
  };

  /** @param {any} e */
  const handleKeyDown = (e) => {
    if (isDisabled || !isClickable) return;
    if (e?.target?.closest?.('.rc-chip-close') || (e?.currentTarget && e.target !== e.currentTarget)) {
      return;
    }
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      onClick(e);
    }
  };

  /** @param {any} e */
  const handleClose = (e) => {
    if (e && typeof e.stopPropagation === 'function') e.stopPropagation();
    if (isDisabled) return;
    if (typeof onClose === 'function') onClose(e);
  };

  return h(
    'rc-chip',
    rest,
    h(
      'span',
      {
        class: cx(
          'rc-chip',
          CHIP_STATUSES.has(status) && `rc-chip-${status}`,
          `rc-chip-${size}`,
          isDisabled && 'rc-chip-disabled',
          isSelected && 'rc-chip-selected',
          isClickable && 'rc-chip-clickable',
          cls,
          className,
        ),
        role: isClickable ? 'button' : undefined,
        tabindex: isClickable && !isDisabled ? '0' : undefined,
        'aria-disabled': isDisabled ? 'true' : undefined,
        'aria-pressed': isClickable ? String(isSelected) : undefined,
        onClick: isClickable ? handleHostClick : undefined,
        onKeyDown: isClickable ? handleKeyDown : undefined,
      },
      icon ? h(RcIcon, { name: icon, class: 'rc-chip-icon' }) : null,
      h('span', { class: 'rc-chip-label' }, ...toChildren(children)),
      closeable
        ? h(
            'button',
            {
              type: 'button',
              class: 'rc-chip-close',
              disabled: isDisabled,
              'aria-label': 'Remove',
              onClick: handleClose,
            },
            h(RcIcon, { name: 'close' }),
          )
        : null,
    ),
  );
}
