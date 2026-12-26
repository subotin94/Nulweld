// @ts-check
/**
 * @nulweld/ui — RcToastHost (`<rc-toast-container>` + `<rc-toast>`).
 * Zero external dependencies; browser-safe.
 */

import { h } from '../../core/index.js';
import { TOAST_TOKEN, tryInject } from '../services.js';
import { cx, renderInlineIcon } from './shared.js';

const TOAST_STATUS_ICONS = {
  success: 'checkmark-circle-2',
  warning: 'alert-triangle',
  danger: 'alert-circle',
  info: 'info',
};

/**
 * 1:1 Resolve `<rc-toast-container>` + `<rc-toast>` wired to `TOAST_TOKEN`.
 *
 * @param {{
 *   position?: 'top-right' | 'top-left' | 'top-center' | 'bottom-right' | 'bottom-left' | 'bottom-center',
 *   service?: any
 * }} [props]
 */
export function RcToastHost(props = {}) {
  const { position = 'top-right', service: propService } = props;
  const service = propService ?? tryInject(TOAST_TOKEN);
  if (!service) return null;

  const activeToasts = service.toasts.value;

  return h(
    'rc-toast-container',
    {
      class: cx('rc-toast-container', `rc-toast-container-${position}`),
      'aria-live': 'polite',
      'aria-atomic': 'false',
    },
    ...(activeToasts || []).map((toast) => {
      const iconName = TOAST_STATUS_ICONS[toast.status] || TOAST_STATUS_ICONS.info;
      return h(
        'rc-toast',
        { key: toast.id, class: 'rc-toast-wrapper' },
        h(
          'div',
          {
            class: cx('rc-toast', `rc-toast-${toast.status}`),
            role: toast.status === 'danger' ? 'alert' : 'status',
          },
          h('span', { class: 'rc-toast-accent', 'aria-hidden': 'true' }),
          renderInlineIcon(iconName, 'rc-toast-icon'),
          h(
            'div',
            { class: 'rc-toast-body' },
            toast.title ? h('p', { class: 'rc-toast-title' }, toast.title) : null,
            h('p', { class: 'rc-toast-message' }, toast.message),
          ),
          h(
            'button',
            {
              type: 'button',
              class: 'rc-toast-close',
              'aria-label': 'Dismiss notification',
              onClick: () => service.dismiss(toast.id),
            },
            renderInlineIcon('close'),
          ),
          toast.durationMs > 0 && Number.isFinite(toast.durationMs)
            ? h('span', {
                class: cx('rc-toast-progress', `rc-toast-progress-${toast.status}`),
                style: { animationDuration: `${toast.durationMs}ms` },
                'aria-hidden': 'true',
              })
            : null,
        ),
      );
    }),
  );
}
