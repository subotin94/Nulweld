// @ts-check
/**
 * @nulweld/components — NcMenu, NcMenuItem & NcMenuSeparator (`<nc-menu>`).
 * Zero external dependencies; browser-safe.
 */

import { h, Component, signal, computed, effect, createContext, getContext } from '../../core/index.js';
import {
  cx,
  unwrap,
  toChildren,
  toRenderableChildren,
  createUiId,
  cloneVNodeWithProps,
  computeFixedOverlayStyle,
  collectElements,
  sanitizeCssLength,
} from './shared.js';
import { NcIcon } from './icon.js';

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
 * Nulweld `<nc-menu-separator>` horizontal divider.
 */
export function NcMenuSeparator(props = {}) {
  const { class: cls, className, ...rest } = props;
  return h('nc-menu-separator', {
    ...rest,
    role: 'separator',
    class: cx('nc-menu-separator', cls, className),
  });
}

/**
 * Nulweld `<nc-menu-item>` action button inside `<NcMenu>`.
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
export function NcMenuItem(props = {}) {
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
    'nc-menu-item',
    {
      ...rest,
      role: 'none',
      class: cx(
        'nc-menu-item',
        danger && 'nc-menu-item-danger',
        isDisabled && 'nc-menu-item-disabled',
        cls,
        className,
      ),
    },
    h(
      'button',
      {
        type: 'button',
        role: 'menuitem',
        tabindex: -1,
        class: 'nc-menu-item-btn',
        disabled: isDisabled,
        onClick: handleClick,
      },
      icon
        ? typeof icon === 'string'
          ? h(NcIcon, { name: icon, class: 'nc-menu-item-icon', size: '16px' })
          : h('span', { class: 'nc-menu-item-icon', 'aria-hidden': 'true' }, icon)
        : null,
      h('span', { class: 'nc-menu-item-label' }, ...toChildren(children)),
    ),
  );
}

/**
 * Nulweld `<nc-menu>` dropdown menu with trigger, outside-click & Escape close,
 * supporting both `items` array and declarative `<NcMenuItem>` / `<NcMenuSeparator>` children.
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
export class NcMenu extends Component {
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
  menuId = createUiId('nc-menu');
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
    const firstChild = wrap.firstChild;
    const target =
      focusable ||
      (firstChild && typeof firstChild.focus === 'function' ? firstChild : wrap);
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
        if (e.key === 'Escape' && !e.defaultPrevented) {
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
        const innerBtn = collectElements(wrap, (el) => el.tagName === 'BUTTON' || el.hasAttribute?.('ncButton'))[0];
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
        return;
      }
      if (
        typeof key === 'string' &&
        key.length === 1 &&
        !e.ctrlKey &&
        !e.metaKey &&
        !e.altKey &&
        /\S/.test(key)
      ) {
        const enabled = this.getEnabledMenuItems();
        if (enabled.length === 0) return;
        const activeEl = typeof document !== 'undefined' ? document.activeElement : null;
        const currentIdx = enabled.indexOf(activeEl);
        const needle = key.toLowerCase();
        for (let offset = 1; offset <= enabled.length; offset++) {
          const candidate = enabled[(currentIdx + offset + enabled.length) % enabled.length];
          const labelEl =
            typeof candidate?.querySelector === 'function'
              ? candidate.querySelector('.nc-menu-item-label')
              : null;
          const text = String(labelEl?.textContent ?? candidate?.textContent ?? '').trim().toLowerCase();
          if (text.startsWith(needle)) {
            if (typeof e.preventDefault === 'function') e.preventDefault();
            if (typeof candidate.focus === 'function') candidate.focus();
            break;
          }
        }
      }
    };

    const resolvedMinWidth = sanitizeCssLength(minWidth, { allowZero: true }) ?? '160px';

    const triggerIsVNode = Boolean(
      trigger && typeof trigger === 'object' && (typeof trigger.type === 'string' || typeof trigger.type === 'function'),
    );
    const fallbackTriggerChildren = !triggerIsVNode ? toRenderableChildren(trigger) : [];
    const renderedTrigger = triggerIsVNode
      ? cloneVNodeWithProps(trigger, {
          'aria-haspopup': 'menu',
          'aria-expanded': isOpen ? 'true' : 'false',
          'aria-controls': isOpen ? menuPanelId : undefined,
          ...(isDisabled ? { disabled: true, 'aria-disabled': 'true' } : {}),
        })
      : fallbackTriggerChildren.length > 0
        ? h(
            'button',
            {
              type: 'button',
              class: 'nc-menu-trigger-btn',
              disabled: isDisabled,
              'aria-disabled': isDisabled ? 'true' : undefined,
              'aria-haspopup': 'menu',
              'aria-expanded': isOpen ? 'true' : 'false',
              'aria-controls': isOpen ? menuPanelId : undefined,
            },
            ...fallbackTriggerChildren,
          )
        : null;

    const resolvedItems = unwrap(items);
    const itemNodes = Array.isArray(resolvedItems)
      ? resolvedItems.map((item, idx) =>
          item?.separator
            ? h(NcMenuSeparator, { key: `sep-${idx}` })
            : h(
                NcMenuItem,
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
          class: cx('nc-menu-host', isOpen && 'nc-menu-open', cls, className),
        },
        h(
          'span',
          {
            ref: this.triggerWrapRef,
            class: 'nc-menu-trigger',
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
              } else if (e.key === 'Escape' && isOpen && !e.defaultPrevented) {
                e.preventDefault();
                if (typeof e.stopPropagation === 'function') e.stopPropagation();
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
                  'nc-menu-panel',
                  'nc-menu-overlay',
                  overlayStyle && 'nc-overlay-fixed',
                  align === 'end' && 'nc-menu-overlay-end',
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
