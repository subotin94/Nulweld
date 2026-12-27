// @ts-check
/**
 * @nulweld/ui — `NcPopover` (`<nc-popover>`).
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
  popoverId = createUiId('nc-popover');
  /** @type {ReturnType<typeof setTimeout> | null} */
  hoverTimer = null;

  isDisabledSignal = computed(() => Boolean(unwrap((this.props || {}).disabled ?? false)));
  isOpenSignal = computed(() => {
    const props = this.props || {};
    const controlled = props.open !== undefined;
    const raw = controlled ? Boolean(unwrap(props.open)) : this.internalOpen.value;
    return raw && !this.isDisabledSignal.value;
  });

  onInit() {
    if ((this.props || {}).defaultOpen) {
      this.internalOpen.value = true;
    }
  }

  _setOpen(next) {
    const props = this.props || {};
    if (next && Boolean(unwrap(props.disabled ?? false))) return;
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
        if ((this.props || {}).closeOnEscape === false) return;
        if (e.key === 'Escape') {
          this._setOpen(false);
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
      const placement = PLACEMENTS.has(String(unwrap((this.props || {}).placement)))
        ? String(unwrap((this.props || {}).placement))
        : 'bottom';
      const updatePos = () => {
        if (placement === 'bottom' || placement === 'top') {
          this.overlayStyle.value = computeFixedOverlayStyle(this.hostRef.current, {
            minSpace: 160,
            minWidth: 224,
            preferredSide: placement,
          });
        } else {
          this.overlayStyle.value = null;
        }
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
      disabled = false,
      closeOnOutsideClick: _closeOut,
      closeOnEscape: _closeEsc,
      onOpenChange: _onOpenChange,
      children,
      class: cls,
      className,
      ...rest
    } = this.props || {};

    const isDisabled = Boolean(unwrap(disabled));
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
            onClick: isHover
              ? trigger.props?.onClick
              : (/** @type {any} */ ev) => {
                  if (typeof trigger.props?.onClick === 'function') trigger.props.onClick(ev);
                  toggle();
                },
          })
        : trigger !== undefined && trigger !== null && trigger !== false
          ? h(
              'button',
              {
                type: 'button',
                disabled: isDisabled,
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
        onFocusIn: isHover ? handleHoverEnter : undefined,
        onFocusOut: isHover ? handleFocusOut : undefined,
      },
      triggerNode,
      isOpen
        ? h(
            'div',
            {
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
