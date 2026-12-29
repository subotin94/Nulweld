// @ts-check
/**
 * @nulweld/components — `NcDrawer` (native `<dialog>` slide-over side sheet).
 * Zero external dependencies; browser-safe & SSR-safe.
 */

import { h, Component, isServer } from '../../core/index.js';
import { cx, unwrap, toChildren, createUiId, renderInlineIcon } from './shared.js';

const PLACEMENTS = new Set(['right', 'left', 'top', 'bottom']);
const SIZES = new Set(['sm', 'md', 'lg', 'full']);

/**
 * Native `<dialog>` top-layer slide-over drawer (`left` | `right` | `top` | `bottom`).
 * Uses native `showModal()` focus trapping, `::backdrop`, Escape cancellation, and outside-click dismissal.
 *
 * @param {{
 *   open?: boolean | { value: boolean, peek: () => boolean },
 *   placement?: 'right' | 'left' | 'top' | 'bottom',
 *   size?: 'sm' | 'md' | 'lg' | 'full',
 *   title?: any,
 *   subtitle?: any,
 *   footer?: any,
 *   closable?: boolean,
 *   closeOnBackdrop?: boolean,
 *   closeOnEscape?: boolean,
 *   closeLabel?: string,
 *   onClose?: () => void,
 *   children?: any,
 *   class?: string,
 *   className?: string,
 *   [key: string]: any
 * }} [props]
 */
export class NcDrawer extends Component {
  /** @type {{ current: any }} */
  dialogRef = { current: null };
  drawerId = createUiId('nc-drawer');
  suppressClose = false;
  sawMouseDown = false;
  backdropMouseDown = false;

  _syncModalState() {
    const el = this.dialogRef.current;
    if (!el) return;
    const isOpen = Boolean(unwrap((this.props || {}).open ?? false));

    if (isOpen) {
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
          if (el.open && typeof el.close === 'function') {
            this.suppressClose = true;
            try {
              el.close();
            } catch {
              // Ignore non-modal close errors before upgrading to modal
            } finally {
              this.suppressClose = false;
            }
          }
          try {
            el.showModal();
          } catch {
            if (typeof el.setAttribute === 'function') el.setAttribute('open', '');
          }
        }
      } else if (typeof el.setAttribute === 'function') {
        el.setAttribute('open', '');
      }
    } else {
      if (typeof el.close === 'function' && el.open) {
        this.suppressClose = true;
        try {
          el.close();
        } catch {
          // Ignore already-closed dialog errors
        } finally {
          this.suppressClose = false;
        }
      } else if (typeof el.removeAttribute === 'function') {
        el.removeAttribute('open');
      }
    }
  }

  afterViewInit() {
    this._syncModalState();
  }

  afterViewChecked() {
    this._syncModalState();
  }

  onDestroy() {
    this._closeNativeDialog();
  }

  /**
   * Close the native `<dialog>` while it is still in the document. Removing an open modal dialog
   * without `close()` skips the browser's focus restoration, so keyboard focus was dropped on
   * `<body>` instead of returning to the control that opened the drawer.
   */
  _closeNativeDialog() {
    const el = this.dialogRef.current;
    if (el && typeof el.close === 'function' && el.open) {
      this.suppressClose = true;
      try {
        el.close();
      } catch {
        // Ignore teardown close errors
      } finally {
        this.suppressClose = false;
      }
    }
  }

  render() {
    const {
      open = false,
      placement = 'right',
      size = 'md',
      title,
      subtitle,
      footer,
      closable = true,
      closeOnBackdrop = true,
      closeOnEscape = true,
      closeLabel = 'Close drawer',
      onClose,
      children,
      class: cls,
      className,
      ...rest
    } = this.props || {};

    const isOpen = Boolean(unwrap(open));
    if (!isOpen) {
      // About to unmount the <dialog>: close it first (see _closeNativeDialog).
      this._closeNativeDialog();
      return null;
    }

    const resolvedPlacement = PLACEMENTS.has(String(unwrap(placement))) ? String(unwrap(placement)) : 'right';
    const resolvedSize = SIZES.has(String(unwrap(size))) ? String(unwrap(size)) : 'md';
    const onServer = isServer();
    const titleId = `${this.drawerId}-title`;

    const requestClose = () => {
      if (typeof onClose === 'function') onClose();
    };

    /** @param {any} event */
    const handleCancel = (event) => {
      if (typeof event?.preventDefault === 'function') event.preventDefault();
      if (closeOnEscape !== false) requestClose();
    };

    const handleNativeClose = () => {
      if (this.suppressClose) return;
      const el = this.dialogRef.current;
      if (el && el.open) return;
      requestClose();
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
      if (closeOnBackdrop !== false && event.target === event.currentTarget && allowedByMouseDown) {
        requestClose();
      }
    };

    const hasHeader = Boolean(title || subtitle || closable);
    const renderedFooter = typeof footer === 'function' ? footer({ close: requestClose }) : footer;

    return h(
      'dialog',
      {
        ...rest,
        ref: this.dialogRef,
        open: onServer ? true : undefined,
        class: cx(
          'nc-drawer-native',
          `nc-drawer-${resolvedPlacement}`,
          `nc-drawer-${resolvedSize}`,
          cls,
          className,
        ),
        'aria-modal': 'true',
        'aria-labelledby': title ? titleId : rest['aria-labelledby'],
        'aria-label': !title && !rest['aria-labelledby'] ? rest['aria-label'] || 'Drawer' : rest['aria-label'],
        onCancel: handleCancel,
        onClose: handleNativeClose,
        onMouseDown: handleMouseDown,
        onClick: handleBackdropClick,
      },
      h(
        'nc-drawer',
        { class: 'nc-drawer-panel', tabindex: '-1' },
        hasHeader
          ? h(
              'header',
              { class: 'nc-drawer-header' },
              h(
                'div',
                { class: 'nc-drawer-header-text' },
                title ? h('h2', { id: titleId, class: 'nc-drawer-title' }, title) : null,
                subtitle ? h('p', { class: 'nc-drawer-subtitle' }, subtitle) : null,
              ),
              closable
                ? h(
                    'button',
                    {
                      type: 'button',
                      class: 'nc-drawer-close-btn',
                      'aria-label': closeLabel,
                      onClick: requestClose,
                    },
                    renderInlineIcon('close'),
                  )
                : null,
            )
          : null,
        h('div', { class: 'nc-drawer-body' }, ...toChildren(children)),
        renderedFooter ? h('footer', { class: 'nc-drawer-footer' }, renderedFooter) : null,
      ),
    );
  }
}
