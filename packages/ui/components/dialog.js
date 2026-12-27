// @ts-check
/**
 * @nulweld/ui — RcDialogHost (`<dialog>` wrapping `<rc-dialog-container class="rc-dialog">`).
 * Zero external dependencies; browser-safe.
 */

import { h, Fragment, Component, isServer } from '../../core/index.js';
import { DIALOG_TOKEN, tryInject } from '../services.js';
import { cx, renderInlineIcon } from './shared.js';

/**
 * Internal single modal dialog rendered via native `<dialog>` wrapping
 * 1:1 Resolve `<rc-dialog-container class="rc-dialog">` with `[rcDialogTitle]`,
 * `[rcDialogContent]`, and `[rcDialogActions]`.
 *
 * @param {{ entry: any }} props
 */
class RcDialogItem extends Component {
  /** @type {{ current: any }} */
  dialogRef = { current: null };
  suppressClose = false;
  sawMouseDown = false;
  backdropMouseDown = false;

  afterViewInit() {
    const el = this.dialogRef.current;
    if (!el) return;

    if (typeof el.showModal === 'function') {
      let alreadyModal = false;
      if (typeof el.matches === 'function') {
        try {
          alreadyModal = Boolean(el.matches(':modal'));
        } catch {
          alreadyModal = false;
        }
      }
      if (!alreadyModal) {
        // SSR-hydrated `<dialog open>` is non-modal: close first, then promote via showModal()
        if (el.open && typeof el.close === 'function') {
          this.suppressClose = true;
          try {
            el.close();
          } catch {
            // Ignore close errors during modal upgrade
          } finally {
            this.suppressClose = false;
          }
        }
        try {
          el.showModal();
        } catch {
          if (typeof el.setAttribute === 'function') {
            el.setAttribute('open', '');
          }
        }
      }
    } else if (typeof el.setAttribute === 'function') {
      el.setAttribute('open', '');
    }

    return () => {
      if (typeof el.close === 'function' && el.open) {
        this.suppressClose = true;
        try {
          el.close();
        } catch {
          // Ignore already-closed dialog errors
        } finally {
          this.suppressClose = false;
        }
      }
    };
  }

  render() {
    const { entry } = this.props;
    const onServer = isServer();

    /** @param {any} event */
    const handleCancel = (event) => {
      event.preventDefault();
      if (entry.closeOnEscape !== false) {
        entry.close(undefined);
      }
    };

    /** Synchronize external native `<dialog>` closes (e.g. `el.close()`, `<form method="dialog">`). */
    const handleNativeClose = () => {
      if (this.suppressClose) return;
      const el = this.dialogRef.current;
      if (el && el.open) return;
      entry.close(undefined);
    };

    /** @param {any} event */
    const handleMouseDown = (event) => {
      this.sawMouseDown = true;
      this.backdropMouseDown = event.target === event.currentTarget;
    };

    /** @param {any} event */
    const handleBackdropClick = (event) => {
      const allowedByMouseDown = !this.sawMouseDown || this.backdropMouseDown;
      this.sawMouseDown = false;
      this.backdropMouseDown = false;
      if (entry.closeOnBackdrop !== false && event.target === event.currentTarget && allowedByMouseDown) {
        entry.close(undefined);
      }
    };

    const titleId = `${entry.id}-title`;
    const confirmOpts = entry.confirmOptions;
    const bodyContent = confirmOpts
      ? h('p', { style: 'margin: 0;' }, confirmOpts.message)
      : typeof entry.content === 'function'
        ? entry.content({ close: entry.close })
        : entry.content;

    const footerContent = confirmOpts
      ? h(
          Fragment,
          null,
          h(
            'button',
            {
              rcButton: '',
              type: 'button',
              class: 'rc-button rc-button-ghost rc-button-secondary rc-button-md',
              onClick: () => {
                confirmOpts.settle(false);
                entry.close(false);
              },
            },
            confirmOpts.cancelText,
          ),
          h(
            'button',
            {
              rcButton: '',
              type: 'button',
              class: cx(
                'rc-button',
                'rc-button-filled',
                `rc-button-${confirmOpts.status || 'primary'}`,
                'rc-button-md',
              ),
              onClick: () => {
                confirmOpts.settle(true);
                entry.close(true);
              },
            },
            confirmOpts.confirmText,
          ),
        )
      : typeof entry.footer === 'function'
        ? entry.footer({ close: entry.close })
        : entry.footer;

    return h(
      'dialog',
      {
        ref: this.dialogRef,
        open: onServer ? true : undefined,
        class: cx('rc-dialog-native', `rc-dialog-${entry.size || 'md'}`),
        'aria-modal': 'true',
        'aria-labelledby': entry.title ? titleId : undefined,
        'aria-label': entry.title ? undefined : 'Dialog',
        onCancel: handleCancel,
        onClose: handleNativeClose,
        onMouseDown: handleMouseDown,
        onClick: handleBackdropClick,
      },
      h(
        'rc-dialog-container',
        {
          class: 'rc-dialog',
          tabindex: '-1',
        },
        h(
          'button',
          {
            type: 'button',
            class: 'rc-dialog-close-btn',
            'aria-label': 'Close dialog',
            onClick: () => entry.close(undefined),
          },
          renderInlineIcon('close'),
        ),
        h(
          'div',
          { class: 'rc-dialog-inner' },
          entry.title
            ? h('h2', { id: titleId, rcDialogTitle: '', class: 'rc-dialog-title' }, entry.title)
            : null,
          h('div', { rcDialogContent: '', class: 'rc-dialog-content' }, bodyContent),
          footerContent
            ? h('div', { rcDialogActions: '', class: 'rc-dialog-actions' }, footerContent)
            : null,
        ),
      ),
    );
  }
}

/**
 * Renders all open dialogs managed by `DIALOG_TOKEN`.
 *
 * @param {{ service?: any }} [props]
 */
export function RcDialogHost(props = {}) {
  const service = props.service ?? tryInject(DIALOG_TOKEN);
  if (!service) return null;

  const activeDialogs = service.dialogs.value;
  if (!activeDialogs || activeDialogs.length === 0) return null;

  return h(
    Fragment,
    null,
    ...activeDialogs.map((entry) => h(RcDialogItem, { key: entry.id, entry })),
  );
}
