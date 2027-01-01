// @ts-check
/**
 * @nulweld/components — NcToastHost (`<nc-toast-container>` + `<nc-toast>`).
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

/** @type {WeakMap<object, { hovered: boolean, focused: boolean }>} */
const toastInteractionState = new WeakMap();

/**
 * @param {object} toast
 * @returns {{ hovered: boolean, focused: boolean }}
 */
function getInteractionState(toast) {
  let state = toastInteractionState.get(toast);
  if (!state) {
    state = { hovered: false, focused: false };
    toastInteractionState.set(toast, state);
  }
  return state;
}

/**
 * Nulweld `<nc-toast-container>` + `<nc-toast>` wired to `TOAST_TOKEN`.
 *
 * @param {{
 *   position?: 'top-right' | 'top-left' | 'top-center' | 'bottom-right' | 'bottom-left' | 'bottom-center',
 *   service?: any
 * }} [props]
 */
export function NcToastHost(props = {}) {
  const { position = 'top-right', service: propService } = props;
  const service = propService ?? tryInject(TOAST_TOKEN);
  if (!service) return null;

  const activeToasts = service.toasts.value;

  return h(
    'nc-toast-container',
    {
      class: cx('nc-toast-container', `nc-toast-container-${position}`),
      'aria-live': 'polite',
      'aria-atomic': 'false',
    },
    ...(activeToasts || []).map((toast) => {
      const iconName = TOAST_STATUS_ICONS[toast.status] || TOAST_STATUS_ICONS.info;
      const interaction = getInteractionState(toast);
      const syncPauseState = () => {
        if (interaction.hovered || interaction.focused) {
          if (typeof service.pause === 'function') service.pause(toast.id);
        } else {
          if (typeof service.resume === 'function') service.resume(toast.id);
        }
      };
      return h(
        'nc-toast',
        { key: toast.id, class: 'nc-toast-wrapper' },
        h(
          'div',
          {
            class: cx('nc-toast', `nc-toast-${toast.status}`),
            role: toast.status === 'danger' ? 'alert' : 'status',
            onMouseEnter: () => {
              interaction.hovered = true;
              syncPauseState();
            },
            onMouseLeave: () => {
              interaction.hovered = false;
              syncPauseState();
            },
            onFocusIn: () => {
              interaction.focused = true;
              syncPauseState();
            },
            onFocusOut: (/** @type {any} */ e) => {
              const hostEl = e?.currentTarget;
              const nextTarget = e?.relatedTarget;
              if (hostEl && nextTarget && typeof hostEl.contains === 'function' && hostEl.contains(nextTarget)) {
                return;
              }
              interaction.focused = false;
              syncPauseState();
            },
          },
          h('span', { class: 'nc-toast-accent', 'aria-hidden': 'true' }),
          renderInlineIcon(iconName, 'nc-toast-icon'),
          h(
            'div',
            { class: 'nc-toast-body' },
            toast.title ? h('p', { class: 'nc-toast-title' }, toast.title) : null,
            h('p', { class: 'nc-toast-message' }, toast.message),
          ),
          h(
            'button',
            {
              type: 'button',
              class: 'nc-toast-close',
              'aria-label': 'Dismiss notification',
              onClick: () => service.dismiss(toast.id),
            },
            renderInlineIcon('close'),
          ),
          toast.durationMs > 0 && Number.isFinite(toast.durationMs)
            ? h('span', {
                class: cx('nc-toast-progress', `nc-toast-progress-${toast.status}`),
                style: { animationDuration: `${toast.durationMs}ms` },
                'aria-hidden': 'true',
              })
            : null,
        ),
      );
    }),
  );
}
