// @ts-check
/**
 * @nulweld/components — `NcPopover` (`<nc-popover>`).
 * Interactive floating panel anchored to a trigger with click/hover modes, fixed-overlay escape,
 * outside-click dismissal, Escape close, and controlled/uncontrolled support.
 */

import { h, Component, signal, computed, effect } from '../../core/index.js';
import {
  cx,
  unwrap,
  toChildren,
  createUiId,
  cloneVNodeWithProps,
  computeFixedOverlayStyle,
  collectElements,
} from './shared.js';

const PLACEMENTS = new Set(['top', 'bottom', 'left', 'right']);

/**
 * `<nc-popover>` — Interactive anchored popover card for rich contextual content or actions.
 *
 * @param {{
 *   open?: boolean | { value: boolean, peek: () => boolean },
 *   defaultOpen?: boolean,
 *   trigger?: any,
 *   title?: any,
 *   content?: any,
 *   placement?: 'top' | 'bottom' | 'left' | 'right',
 *   triggerMode?: 'click' | 'hover',
 *   disabled?: boolean | { value: boolean, peek: () => boolean },
 *   closeOnOutsideClick?: boolean,
 *   closeOnEscape?: boolean,
 *   onOpenChange?: (open: boolean) => void,
 *   children?: any,
 *   class?: string,
 *   className?: string,
 *   [key: string]: any
 * }} [props]
 */
export class NcPopover extends Component {
  internalOpen = signal(false);
  overlayStyle = signal(/** @type {Record<string, string | number> | null} */ (null));
  /** @type {{ current: any }} */
  hostRef = { current: null };
  /** @type {{ current: any }} */
  triggerRef = { current: null };
  /** @type {{ current: any }} */
  panelRef = { current: null };
  popoverId = createUiId('nc-popover');
  /** @type {ReturnType<typeof setTimeout> | null} */
  hoverTimer = null;
  _suppressFocusOpen = false;

  _isDisabled() {
    const props = this.props || {};
    const trigger = props.trigger;
    const triggerVNodeDisabled = Boolean(
      trigger &&
        typeof trigger === 'object' &&
        (unwrap(trigger.props?.disabled) ||
          unwrap(trigger.props?.loading) ||
          trigger.props?.['aria-disabled'] === 'true'),
    );
    return Boolean(unwrap(props.disabled ?? false)) || triggerVNodeDisabled;
  }

  isDisabledSignal = computed(() => this._isDisabled());
  isOpenSignal = computed(() => {
    const props = this.props || {};
    const controlled = props.open !== undefined;
    const raw = controlled ? Boolean(unwrap(props.open)) : this.internalOpen.value;
    return raw && !this.isDisabledSignal.value;
  });

  onInit() {
    if ((this.props || {}).defaultOpen && !this._isDisabled()) {
      this.internalOpen.value = true;
    }
  }

  _setOpen(next) {
    const props = this.props || {};
    if (next && this._isDisabled()) return;
    if (props.open === undefined) {
      this.internalOpen.value = Boolean(next);
    }
    if (typeof props.onOpenChange === 'function') {
      props.onOpenChange(Boolean(next));
    }
  }

  _clearHoverTimer() {
    if (this.hoverTimer !== null) {
      clearTimeout(this.hoverTimer);
      this.hoverTimer = null;
    }
  }

  _focusTrigger() {
    if (this.triggerRef.current && typeof this.triggerRef.current.focus === 'function') {
      this.triggerRef.current.focus();
      return;
    }
    const host = this.hostRef.current;
    if (!host) return;
    const panel = this.panelRef.current;
    /** @param {any} el */
    const isInsidePanel = (el) => {
      if (!panel) return false;
      return el === panel || (typeof panel.contains === 'function' && panel.contains(el));
    };
    const triggerMatch = collectElements(
      host,
      (el) =>
        !isInsidePanel(el) &&
        typeof el.getAttribute === 'function' &&
        el.getAttribute('aria-haspopup') === 'dialog' &&
        typeof el.focus === 'function',
    )[0];
    if (triggerMatch) {
      triggerMatch.focus();
      return;
    }
    const fallbackMatch = collectElements(
      host,
      (el) =>
        !isInsidePanel(el) &&
        typeof el.focus === 'function' &&
        (el.tagName === 'BUTTON' ||
          el.tagName === 'A' ||
          el.tagName === 'INPUT' ||
          (typeof el.getAttribute === 'function' && el.getAttribute('tabindex') !== null)),
    )[0];
    if (fallbackMatch) {
      fallbackMatch.focus();
    }
  }

  /** @param {any} e */
  _handleEscape(e) {
    if ((this.props || {}).closeOnEscape === false) return;
    if (typeof e?.preventDefault === 'function') e.preventDefault();
    if (typeof e?.stopPropagation === 'function') e.stopPropagation();
    const panel = this.panelRef.current;
    const activeEl = typeof document !== 'undefined' ? document.activeElement : null;
    const wasFocusInPanel = Boolean(
      panel &&
        activeEl &&
        (activeEl === panel || (typeof panel.contains === 'function' && panel.contains(activeEl))),
    );
    this._clearHoverTimer();
    this._setOpen(false);
    if (wasFocusInPanel) {
      this._suppressFocusOpen = true;
      try {
        this._focusTrigger();
      } finally {
        this._suppressFocusOpen = false;
      }
    }
  }

  afterViewInit() {
    const disposeDisabled = effect(() => {
      if (this.isDisabledSignal.value && this.internalOpen.peek()) {
        this.internalOpen.value = false;
      }
    });

    const disposeOutside = effect(() => {
      if (
        !this.isOpenSignal.value ||
        typeof document === 'undefined' ||
        typeof document.addEventListener !== 'function'
      ) {
        return;
      }
      const onMouseDown = (/** @type {any} */ e) => {
        if ((this.props || {}).closeOnOutsideClick === false) return;
        const host = this.hostRef.current;
        if (host && typeof host.contains === 'function' && !host.contains(e.target)) {
          this._setOpen(false);
        }
      };
      const onKeyDown = (/** @type {any} */ e) => {
        if (e.key === 'Escape' && !e.defaultPrevented) {
          this._handleEscape(e);
        }
      };
      document.addEventListener('mousedown', onMouseDown);
      document.addEventListener('keydown', onKeyDown);
      return () => {
        if (typeof document.removeEventListener === 'function') {
          document.removeEventListener('mousedown', onMouseDown);
          document.removeEventListener('keydown', onKeyDown);
        }
      };
    });

    const disposePos = effect(() => {
      if (!this.isOpenSignal.value) {
        this.overlayStyle.value = null;
        return;
      }
      const rawPlacement = String(unwrap((this.props || {}).placement));
      const placement = /** @type {'top' | 'bottom' | 'left' | 'right'} */ (
        PLACEMENTS.has(rawPlacement) ? rawPlacement : 'bottom'
      );
      const updatePos = () => {
        this.overlayStyle.value = computeFixedOverlayStyle(this.hostRef.current, {
          minSpace: 160,
          minWidth: 224,
          estHeight: 160,
          preferredSide: placement,
        });
      };
      updatePos();
      if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
        window.addEventListener('scroll', updatePos, true);
        window.addEventListener('resize', updatePos);
        return () => {
          if (typeof window.removeEventListener === 'function') {
            window.removeEventListener('scroll', updatePos, true);
            window.removeEventListener('resize', updatePos);
          }
        };
      }
    });

    return () => {
      this._clearHoverTimer();
      disposeDisabled();
      disposeOutside();
      disposePos();
    };
  }

  render() {
    const {
      open: _open,
      defaultOpen: _defaultOpen,
      trigger,
      title,
      content,
      placement = 'bottom',
      triggerMode = 'click',
      disabled: _disabled = false,
      closeOnOutsideClick: _closeOut,
      closeOnEscape: _closeEsc,
      onOpenChange: _onOpenChange,
      onKeyDown: userOnKeyDown,
      children,
      class: cls,
      className,
      ...rest
    } = this.props || {};

    const isDisabled = this._isDisabled();
    const isOpen = this.isOpenSignal.value;
    const resolvedPlacement = PLACEMENTS.has(String(unwrap(placement))) ? String(unwrap(placement)) : 'bottom';
    const isHover = triggerMode === 'hover';
    const popoverId = this.popoverId;
    const titleId = `${popoverId}-title`;

    const close = () => this._setOpen(false);
    const toggle = () => {
      if (!isDisabled) this._setOpen(!isOpen);
    };

    const handleHoverEnter = () => {
      if (!isHover || isDisabled) return;
      this._clearHoverTimer();
      this._setOpen(true);
    };

    const handleFocusIn = () => {
      if (this._suppressFocusOpen) {
        this._suppressFocusOpen = false;
        return;
      }
      handleHoverEnter();
    };

    const handleHostKeyDown = (/** @type {any} */ ev) => {
      if (typeof userOnKeyDown === 'function') userOnKeyDown(ev);
      if (isOpen && ev?.key === 'Escape' && !ev.defaultPrevented && (this.props || {}).closeOnEscape !== false) {
        this._handleEscape(ev);
      }
    };

    const handleHoverLeave = () => {
      if (!isHover) return;
      this._clearHoverTimer();
      this.hoverTimer = setTimeout(() => {
        this.hoverTimer = null;
        this._setOpen(false);
      }, 120);
    };

    const handleFocusOut = (/** @type {any} */ ev) => {
      if (!isHover) return;
      const host = this.hostRef.current;
      const nextTarget = ev?.relatedTarget;
      if (host && nextTarget && typeof host.contains === 'function' && host.contains(nextTarget)) {
        return;
      }
      this._clearHoverTimer();
      this._setOpen(false);
    };

    const triggerNode =
      trigger && typeof trigger === 'object' && trigger.type
        ? cloneVNodeWithProps(trigger, {
            'aria-expanded': isOpen ? 'true' : 'false',
            'aria-controls': isOpen ? popoverId : undefined,
            'aria-haspopup': 'dialog',
            ...(isDisabled ? { disabled: true, 'aria-disabled': 'true' } : {}),
            onClick: isHover
              ? isDisabled
                ? (/** @type {any} */ _ev) => {}
                : trigger.props?.onClick
              : (/** @type {any} */ ev) => {
                  if (isDisabled) return;
                  if (typeof trigger.props?.onClick === 'function') trigger.props.onClick(ev);
                  toggle();
                },
          })
        : trigger !== undefined && trigger !== null && trigger !== false
          ? h(
              'button',
              {
                ref: this.triggerRef,
                type: 'button',
                disabled: isDisabled,
                'aria-disabled': isDisabled ? 'true' : undefined,
                'aria-expanded': isOpen ? 'true' : 'false',
                'aria-controls': isOpen ? popoverId : undefined,
                'aria-haspopup': 'dialog',
                onClick: isHover ? undefined : toggle,
              },
              trigger,
            )
          : null;

    const bodyRaw = content !== undefined ? content : toChildren(children);
    const bodyNode = typeof bodyRaw === 'function' ? bodyRaw({ close }) : bodyRaw;
    const fixedStyle = this.overlayStyle.value;

    return h(
      'nc-popover',
      {
        ...rest,
        ref: this.hostRef,
        class: cx('nc-popover-host', cls, className),
        onMouseEnter: isHover ? handleHoverEnter : undefined,
        onMouseLeave: isHover ? handleHoverLeave : undefined,
        onFocusIn: isHover ? handleFocusIn : undefined,
        onFocusOut: isHover ? handleFocusOut : undefined,
        onKeyDown: handleHostKeyDown,
      },
      triggerNode,
      isOpen
        ? h(
            'div',
            {
              ref: this.panelRef,
              id: popoverId,
              role: 'dialog',
              'aria-labelledby': title ? titleId : undefined,
              'aria-label': title ? undefined : 'Popover',
              class: cx(
                'nc-popover-panel',
                `nc-popover-placement-${resolvedPlacement}`,
                fixedStyle && 'nc-popover-fixed',
              ),
              style: fixedStyle || undefined,
            },
            title ? h('div', { id: titleId, class: 'nc-popover-header' }, title) : null,
            h('div', { class: 'nc-popover-body' }, bodyNode),
          )
        : null,
    );
  }
}
