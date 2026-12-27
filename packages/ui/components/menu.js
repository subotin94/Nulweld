// @ts-check
/**
 * @nulweld/ui — RcMenu, RcMenuItem & RcMenuSeparator (`<rc-menu>`).
 * Zero external dependencies; browser-safe.
 */

import { h, Component, signal, computed, effect, createContext, getContext } from '../../core/index.js';
import {
  cx,
  unwrap,
  toChildren,
  createUiId,
  cloneVNodeWithProps,
  computeFixedOverlayStyle,
  collectElements,
  sanitizeCssLength,
} from './shared.js';
import { RcIcon } from './icon.js';

const MenuCloseContext = createContext(/** @type {(() => void) | null} */ (null));

/**
 * Parse a numeric or pixel-length `minWidth` prop for overlay viewport clamping.
 * @param {any} raw
 * @returns {number}
 */
function parseOverlayMinWidth(raw) {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 0) return raw;
  if (typeof raw === 'string') {
    const m = /^(\d+(?:\.\d+)?)(?:px)?$/i.exec(raw.trim());
    if (m) {
      const n = Number(m[1]);
      if (Number.isFinite(n) && n >= 0) return n;
    }
  }
  return 160;
}

/**
 * 1:1 Resolve `<rc-menu-separator>` horizontal divider.
 */
export function RcMenuSeparator(props = {}) {
  const { class: cls, className, ...rest } = props;
  return h('rc-menu-separator', {
    ...rest,
    role: 'separator',
    class: cx('rc-menu-separator', cls, className),
  });
}

/**
 * 1:1 Resolve `<rc-menu-item>` action button inside `<RcMenu>`.
 *
 * @param {{
 *   danger?: boolean,
 *   disabled?: boolean,
 *   icon?: any,
 *   onClick?: (event: any) => void,
 *   children?: any,
 *   class?: string,
 *   className?: string,
 *   [key: string]: any
 * }} [props]
 */
export function RcMenuItem(props = {}) {
  const {
    danger = false,
    disabled = false,
    icon,
    onClick,
    children,
    class: cls,
    className,
    ...rest
  } = props;

  const closeMenu = getContext(MenuCloseContext);
  const isDisabled = Boolean(unwrap(disabled));

  /** @param {any} event */
  function handleClick(event) {
    if (isDisabled) return;
    if (typeof onClick === 'function') onClick(event);
    if (typeof closeMenu === 'function') closeMenu();
  }

  return h(
    'rc-menu-item',
    {
      ...rest,
      role: 'none',
      class: cx(
        'rc-menu-item',
        danger && 'rc-menu-item-danger',
        isDisabled && 'rc-menu-item-disabled',
        cls,
        className,
      ),
    },
    h(
      'button',
      {
        type: 'button',
        role: 'menuitem',
        class: 'rc-menu-item-btn',
        disabled: isDisabled,
        onClick: handleClick,
      },
      icon
        ? typeof icon === 'string'
          ? h(RcIcon, { name: icon, class: 'rc-menu-item-icon', size: '16px' })
          : h('span', { class: 'rc-menu-item-icon', 'aria-hidden': 'true' }, icon)
        : null,
      h('span', { class: 'rc-menu-item-label' }, ...toChildren(children)),
    ),
  );
}

/**
 * 1:1 Resolve `<rc-menu>` dropdown menu with trigger, outside-click & Escape close,
 * supporting both `items` array and declarative `<RcMenuItem>` / `<RcMenuSeparator>` children.
 *
 * @param {{
 *   trigger: any,
 *   items?: Array<{ label?: any, icon?: any, danger?: boolean, disabled?: boolean, separator?: boolean, onClick?: (e: any) => void }>,
 *   align?: 'start' | 'end',
 *   minWidth?: number | string,
 *   disabled?: boolean,
 *   children?: any,
 *   class?: string,
 *   className?: string,
 *   [key: string]: any
 * }} [props]
 */
export class RcMenu extends Component {
  open = signal(false);
  overlayStyle = signal(/** @type {Record<string, string | number> | null} */ (null));
  /** @type {{ current: any }} */
  hostRef = { current: null };
  /** @type {{ current: any }} */
  triggerWrapRef = { current: null };
  /** @type {{ current: any }} */
  panelRef = { current: null };
  /** @type {'first' | 'last' | null} */
  pendingFocus = null;
  menuId = createUiId('rc-menu');
  isDisabledSignal = computed(() => this._isDisabled());
  isOpenSignal = computed(() => this.open.value && !this.isDisabledSignal.value);
  alignSignal = computed(() => (this.props || {}).align ?? 'start');
  minWidthSignal = computed(() => parseOverlayMinWidth((this.props || {}).minWidth ?? 160));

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

  focusTrigger() {
    const wrap = this.triggerWrapRef.current;
    if (!wrap) return;
    const focusable = collectElements(
      wrap,
      (el) =>
        (el.tagName === 'BUTTON' ||
          el.tagName === 'A' ||
          (el.hasAttribute('tabindex') && el.getAttribute('tabindex') !== '-1')) &&
        !el.disabled &&
        el.getAttribute('aria-disabled') !== 'true',
    )[0];
    const target = focusable || wrap.firstChild || wrap;
    if (target && typeof target.focus === 'function') {
      target.focus();
    }
  }

  /** @param {boolean} [restoreFocus=false] */
  closeMenu(restoreFocus = false) {
    this.pendingFocus = null;
    this.open.value = false;
    if (restoreFocus) {
      this.focusTrigger();
    }
  }

  /** @returns {any[]} */
  getEnabledMenuItems() {
    if (!this.panelRef.current) return [];
    return collectElements(
      this.panelRef.current,
      (el) =>
        el.getAttribute('role') === 'menuitem' &&
        !el.disabled &&
        el.getAttribute('aria-disabled') !== 'true',
    );
  }

  _applyPendingFocus() {
    const isOpen = this.open.peek() && !this._isDisabled();
    if (!isOpen) return;
    const mode = this.pendingFocus;
    if (mode) {
      this.pendingFocus = null;
      const enabled = this.getEnabledMenuItems();
      if (enabled.length > 0) {
        const target = mode === 'last' ? enabled[enabled.length - 1] : enabled[0];
        if (target && typeof target.focus === 'function') {
          target.focus();
        }
      }
    }
  }

  afterViewInit() {
    const disposeDisabled = effect(() => {
      if (this.isDisabledSignal.value && this.open.value) {
        this.open.value = false;
      }
    });
    const disposePosition = effect(() => {
      const align = this.alignSignal.value;
      const minW = this.minWidthSignal.value;
      if (!this.isOpenSignal.value) {
        this.overlayStyle.value = null;
        return;
      }
      const updatePos = () => {
        this.overlayStyle.value = computeFixedOverlayStyle(this.triggerWrapRef.current, {
          align,
          minWidth: minW,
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
    const disposeListeners = effect(() => {
      if (!this.isOpenSignal.value || typeof document === 'undefined' || typeof document.addEventListener !== 'function') return;
      /** @param {any} e */
      const onDocMouseDown = (e) => {
        const host = this.hostRef.current;
        if (host && typeof host.contains === 'function' && !host.contains(e.target)) {
          this.closeMenu(false);
        }
      };
      /** @param {any} e */
      const onDocKeyDown = (e) => {
        if (e.key === 'Escape') {
          if (typeof e.preventDefault === 'function') e.preventDefault();
          if (typeof e.stopPropagation === 'function') e.stopPropagation();
          this.closeMenu(true);
        }
      };
      document.addEventListener('mousedown', onDocMouseDown);
      document.addEventListener('keydown', onDocKeyDown);
      return () => {
        if (typeof document.removeEventListener === 'function') {
          document.removeEventListener('mousedown', onDocMouseDown);
          document.removeEventListener('keydown', onDocKeyDown);
        }
      };
    });
    return () => {
      disposeListeners();
      disposePosition();
      disposeDisabled();
    };
  }

  afterViewChecked() {
    this._applyPendingFocus();
  }

  render() {
    const {
      trigger,
      items,
      align = 'start',
      minWidth = 160,
      disabled = false,
      children,
      class: cls,
      className,
      ...rest
    } = this.props || {};

    const menuPanelId = `${this.menuId}-panel`;
    const isDisabled = this._isDisabled();
    const isOpen = this.open.value && !isDisabled;
    const overlayStyle = this.overlayStyle.value;

    /** @param {any} e */
    const isDisabledTarget = (e) => {
      if (isDisabled) return true;
      let node = e?.target;
      const wrap = this.triggerWrapRef.current;
      while (node && node !== wrap) {
        if (node.disabled || node.getAttribute?.('aria-disabled') === 'true') {
          return true;
        }
        node = node.parentNode;
      }
      if (wrap) {
        const innerBtn = collectElements(wrap, (el) => el.tagName === 'BUTTON' || el.hasAttribute?.('rcButton'))[0];
        if (innerBtn && (innerBtn.disabled || innerBtn.getAttribute('aria-disabled') === 'true')) {
          return true;
        }
      }
      return false;
    };

    /** @param {any} e */
    const handleTriggerClick = (e) => {
      if (isDisabledTarget(e)) return;
      if (isOpen) {
        this.closeMenu(false);
      } else {
        this.pendingFocus = 'first';
        this.open.value = true;
      }
    };

    /** @param {any} e */
    const handlePanelKeyDown = (e) => {
      const key = e.key;
      if (key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        this.closeMenu(true);
        return;
      }
      if (key === 'Tab') {
        this.closeMenu(false);
        return;
      }
      if (key === 'ArrowDown' || key === 'ArrowUp' || key === 'Home' || key === 'End') {
        const enabled = this.getEnabledMenuItems();
        if (enabled.length === 0) return;
        e.preventDefault();
        const activeEl = typeof document !== 'undefined' ? document.activeElement : null;
        const currentIdx = enabled.indexOf(activeEl);
        let targetIdx = 0;
        if (key === 'ArrowDown') {
          targetIdx = currentIdx >= 0 ? (currentIdx + 1) % enabled.length : 0;
        } else if (key === 'ArrowUp') {
          targetIdx = currentIdx >= 0 ? (currentIdx - 1 + enabled.length) % enabled.length : enabled.length - 1;
        } else if (key === 'Home') {
          targetIdx = 0;
        } else if (key === 'End') {
          targetIdx = enabled.length - 1;
        }
        const nextItem = enabled[targetIdx];
        if (nextItem && typeof nextItem.focus === 'function') {
          nextItem.focus();
        }
      }
    };

    const resolvedMinWidth = sanitizeCssLength(minWidth, { allowZero: true }) ?? '160px';

    const triggerIsVNode = Boolean(trigger && typeof trigger === 'object' && trigger.type);
    const renderedTrigger = triggerIsVNode
      ? cloneVNodeWithProps(trigger, {
          'aria-haspopup': 'menu',
          'aria-expanded': isOpen ? 'true' : 'false',
          'aria-controls': isOpen ? menuPanelId : undefined,
          ...(isDisabled ? { disabled: true, 'aria-disabled': 'true' } : {}),
        })
      : trigger;

    const resolvedItems = unwrap(items);
    const itemNodes = Array.isArray(resolvedItems)
      ? resolvedItems.map((item, idx) =>
          item?.separator
            ? h(RcMenuSeparator, { key: `sep-${idx}` })
            : h(
                RcMenuItem,
                {
                  key: `item-${idx}`,
                  danger: item?.danger,
                  disabled: item?.disabled,
                  icon: item?.icon,
                  onClick: item?.onClick,
                },
                item?.label,
              ),
        )
      : [];

    return h(
      MenuCloseContext.Provider,
      {
        value: () => {
          const activeEl = typeof document !== 'undefined' ? document.activeElement : null;
          const panel = this.panelRef.current;
          const focusInsidePanelOrBody =
            !activeEl ||
            activeEl === (typeof document !== 'undefined' ? document.body : null) ||
            (panel && typeof panel.contains === 'function' && panel.contains(activeEl));
          this.closeMenu(Boolean(focusInsidePanelOrBody));
        },
      },
      h(
        'div',
        {
          ...rest,
          ref: this.hostRef,
          class: cx('rc-menu-host', isOpen && 'rc-menu-open', cls, className),
        },
        h(
          'span',
          {
            ref: this.triggerWrapRef,
            class: 'rc-menu-trigger',
            ...(triggerIsVNode
              ? {}
              : {
                  'aria-haspopup': 'menu',
                  'aria-expanded': isOpen ? 'true' : 'false',
                  'aria-controls': isOpen ? menuPanelId : undefined,
                }),
            onClick: handleTriggerClick,
            onKeyDown: (/** @type {any} */ e) => {
              if (isDisabledTarget(e)) return;
              if (e.key === 'ArrowDown') {
                e.preventDefault();
                this.pendingFocus = 'first';
                if (isOpen) {
                  this._applyPendingFocus();
                } else {
                  this.open.value = true;
                }
              } else if (e.key === 'ArrowUp') {
                e.preventDefault();
                this.pendingFocus = 'last';
                if (isOpen) {
                  this._applyPendingFocus();
                } else {
                  this.open.value = true;
                }
              } else if (e.key === 'Escape' && isOpen) {
                e.preventDefault();
                this.closeMenu(true);
              }
            },
          },
          renderedTrigger,
        ),
        isOpen
          ? h(
              'div',
              {
                ref: this.panelRef,
                id: menuPanelId,
                class: cx(
                  'rc-menu-panel',
                  'rc-menu-overlay',
                  overlayStyle && 'rc-overlay-fixed',
                  align === 'end' && 'rc-menu-overlay-end',
                ),
                role: 'menu',
                tabindex: '-1',
                style: { ...(overlayStyle || {}), minWidth: resolvedMinWidth },
                onKeyDown: handlePanelKeyDown,
              },
              ...itemNodes,
              ...toChildren(children),
            )
          : null,
      ),
    );
  }
}
