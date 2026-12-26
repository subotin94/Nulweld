// @ts-check
/**
 * `<rc-alert>` — 1:1 Resolve Components inline contextual alert.
 */

import { h, Component, signal } from '../../core/index.js';
import { cx, toChildren } from './shared.js';
import { RcIcon } from './icon.js';
import { RcButton } from './button.js';

/**
 * @param {string} status
 * @returns {string}
 */
function getAlertStatusIcon(status) {
  switch (status) {
    case 'success':
      return 'checkmark-circle-2';
    case 'warning':
      return 'alert-triangle';
    case 'danger':
      return 'alert-circle';
    case 'info':
    default:
      return 'info';
  }
}

/**
 * `<rc-alert>` — 1:1 Resolve Components inline contextual alert.
 *
 * @param {{
 *   status?: 'info' | 'success' | 'warning' | 'danger',
 *   variant?: 'subtle' | 'filled' | 'outline',
 *   title?: any,
 *   dismissible?: boolean,
 *   closable?: boolean,
 *   dismissAriaLabel?: string,
 *   action?: string,
 *   actionIcon?: string,
 *   onClose?: () => void,
 *   onDismiss?: () => void,
 *   onAction?: () => void,
 *   children?: any,
 *   class?: string,
 *   className?: string,
 *   [key: string]: any
 * }} [props]
 */
export class RcAlert extends Component {
  selfDismissed = signal(false);

  render() {
    const {
      status = 'info',
      variant = 'subtle',
      title,
      dismissible,
      closable,
      dismissAriaLabel = 'Dismiss alert',
      action,
      actionIcon = 'refresh-outline',
      onClose,
      onDismiss,
      onAction,
      children,
      class: cls,
      className,
      ...rest
    } = this.props || {};

    if (this.selfDismissed.value) return null;

    const canDismiss = Boolean(dismissible ?? closable);
    const closeHandler = onClose ?? onDismiss;

    const handleClose = () => {
      if (typeof closeHandler === 'function') {
        closeHandler();
      } else {
        this.selfDismissed.value = true;
      }
    };

    return h(
      'rc-alert',
      rest,
      h(
        'div',
        {
          class: cx('rc-alert', `rc-alert-${status}`, `rc-alert-${variant}`, cls, className),
          role: 'alert',
        },
        h(RcIcon, { class: 'rc-alert-icon', name: getAlertStatusIcon(status) }),
        h(
          'div',
          { class: 'rc-alert-body' },
          title ? h('p', { class: 'rc-alert-title' }, title) : null,
          h('div', { class: 'rc-alert-message' }, ...toChildren(children)),
        ),
        action
          ? h(
              'div',
              { class: 'rc-alert-retry' },
              h(
                RcButton,
                { status: 'primary', onClick: onAction },
                h(RcIcon, { name: actionIcon, style: { marginRight: '0.5rem' } }),
                action,
              ),
            )
          : null,
        canDismiss
          ? h(
              'button',
              {
                class: 'rc-alert-close',
                type: 'button',
                'aria-label': dismissAriaLabel,
                onClick: handleClose,
              },
              h(RcIcon, { name: 'close' }),
            )
          : null,
      ),
    );
  }
}
