// @ts-check
/**
 * @nulweld/components — `NcDrawer` (native `<dialog>` slide-over side sheet).
 * Zero external dependencies; browser-safe & SSR-safe.
 */

import { h, Component, isServer, untrack } from '../../core/index.js';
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
  /** @type {any} */
  _previousFocus = null;
  _focusRestored = false;
  _skipFocusRestore = false;

  _capturePreviousFocus(el) {
    if (this._previousFocus || typeof document === 'undefined' || !document.activeElement) return;
    const active = document.activeElement;
    if (active === el || (el && typeof el.contains === 'function' && el.contains(active))) return;
    this._previousFocus = active;
    this._focusRestored = false;
    this._skipFocusRestore = false;
  }

  /**
   * Only restore focus if current focus is unset, on body/documentElement, or still inside the drawer.
   * Leaves caller-managed focus (e.g. `onClose: () => nextField.focus()`) intact.
   * @param {any} el
   * @param {any} [activeOverride]
   */
  _canRestoreFocus(el, activeOverride) {
    if (typeof document === 'undefined') return true;
    const active = activeOverride !== undefined ? activeOverride : document.activeElement;
    if (!active || active === document.body || active === document.documentElement) return true;
    if (el && (active === el || (typeof el.contains === 'function' && el.contains(active)))) return true;
    return false;
  }

  /**
   * @param {any} [el=null]
   * @param {any} [activeBeforeClose]
   */
  _restoreFocus(el = null, activeBeforeClose = undefined) {
    if (this._focusRestored) return;
    this._focusRestored = true;
    const prev = this._previousFocus;
    const shouldSkip = this._skipFocusRestore;
    this._previousFocus = null;
    this._skipFocusRestore = false;
    if (shouldSkip || !prev || typeof prev.focus !== 'function' || prev.disabled) return;
    if (typeof document !== 'undefined') {
      if (activeBeforeClose !== undefined && !this._canRestoreFocus(el, activeBeforeClose)) {
        return;
      }
      if (!this._canRestoreFocus(el)) {
        return;
      }
      if (document.documentElement) {
        if (prev === document.body || prev === document.documentElement) return;
        if (typeof document.documentElement.contains === 'function' && !document.documentElement.contains(prev)) {
          return;
        }
      }
    }
    try {
      prev.focus();
    } catch {
      // Ignore focus errors on detached or non-focusable nodes
    }
  }

  _syncModalState() {
    const el = this.dialogRef.current;
    const isOpen = Boolean(unwrap((this.props || {}).open ?? false));

    if (isOpen) {
      if (!el) return;
      this._skipFocusRestore = false;
      if (
        this._previousFocus &&
        (this._previousFocus === el ||
          (typeof el.contains === 'function' && el.contains(this._previousFocus)))
      ) {
        this._previousFocus = null;
      }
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
          this._capturePreviousFocus(el);
          if (el.open && typeof el.close === 'function') {
            untrack(() => {
              this.suppressClose = true;
              try {
                el.close();
              } catch {
                // Ignore non-modal close errors before upgrading to modal
              } finally {
                this.suppressClose = false;
              }
            });
          }
          try {
            el.showModal();
          } catch {
            if (typeof el.setAttribute === 'function') el.setAttribute('open', '');
          }
        }
      } else {
        this._capturePreviousFocus(el);
        if (typeof el.setAttribute === 'function') el.setAttribute('open', '');
      }
    } else {
      if (el) {
        this._closeNativeDialogOnly();
        if (typeof el.close !== 'function' && typeof el.removeAttribute === 'function') {
          el.removeAttribute('open');
        }
      }
      untrack(() => this._restoreFocus(el));
    }
  }

  afterViewInit() {
    this._syncModalState();
  }

  afterViewChecked() {
    this._syncModalState();
  }

  onDestroy() {
    untrack(() => {
      const el = this.dialogRef.current;
      const activeBeforeClose = typeof document !== 'undefined' ? document.activeElement : undefined;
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
      this._restoreFocus(el, activeBeforeClose);
    });
  }

  /**
   * Close the native `<dialog>` while it is still mounted in the DOM (inside `untrack()`),
   * without calling `_restoreFocus()` inside signal-tracked `render()`. Focus restoration is
   * deferred to `afterViewChecked()` once `<dialog>` has closed and detached.
   */
  _closeNativeDialogOnly() {
    const el = this.dialogRef.current;
    if (!el) return;
    if (!this._canRestoreFocus(el)) {
      this._skipFocusRestore = true;
    }
    if (typeof el.close === 'function' && el.open) {
      untrack(() => {
        this.suppressClose = true;
        try {
          el.close();
        } catch {
          // Ignore teardown close errors
        } finally {
          this.suppressClose = false;
        }
      });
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
      // About to unmount the <dialog>: close it under untrack() first; afterViewChecked() restores focus.
      this._closeNativeDialogOnly();
      return null;
    }

    if (!this._previousFocus) {
      this._capturePreviousFocus(this.dialogRef.current);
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
