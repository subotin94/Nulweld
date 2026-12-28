// @ts-check
/**
 * `<nc-alert>` — Nulweld Components inline contextual alert.
 */

import { h, Component, signal } from '../../core/index.js';
import { cx, toChildren } from './shared.js';
import { NcIcon } from './icon.js';
import { NcButton } from './button.js';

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
 * `<nc-alert>` — Nulweld Components inline contextual alert.
 *
 * @param {{
 *   status?: 'info' | 'success' | 'warning' | 'danger',
 *   variant?: 'subtle' | 'filled' | 'outline',
 *   title?: any,
 *   role?: string,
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
export class NcAlert extends Component {
  selfDismissed = signal(false);

  render() {
    const {
      status = 'info',
      variant = 'subtle',
      title,
      role,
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

    const resolvedRole = role ?? (status === 'danger' || status === 'warning' ? 'alert' : 'status');

    return h(
      'nc-alert',
      rest,
      h(
        'div',
        {
          class: cx('nc-alert', `nc-alert-${status}`, `nc-alert-${variant}`, cls, className),
          role: resolvedRole,
        },
        h(NcIcon, { class: 'nc-alert-icon', name: getAlertStatusIcon(status) }),
        h(
          'div',
          { class: 'nc-alert-body' },
          title ? h('p', { class: 'nc-alert-title' }, title) : null,
          h('div', { class: 'nc-alert-message' }, ...toChildren(children)),
        ),
        action
          ? h(
              'div',
              { class: 'nc-alert-retry' },
              h(
                NcButton,
                { status: 'primary', onClick: onAction },
                h(NcIcon, { name: actionIcon, style: { marginRight: '0.5rem' } }),
                action,
              ),
            )
          : null,
        canDismiss
          ? h(
              'button',
              {
                class: 'nc-alert-close',
                type: 'button',
                'aria-label': dismissAriaLabel,
                onClick: handleClose,
              },
              h(NcIcon, { name: 'close' }),
            )
          : null,
      ),
    );
  }
}
