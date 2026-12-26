// @ts-check
/**
 * @nulweld/ui — RcMenu, RcMenuItem & RcMenuSeparator (`<rc-menu>`).
 * Zero external dependencies; browser-safe.
 */

import { h, createContext, useContext, useState, useEffect, useRef } from '../../core/index.js';
import {
  cx,
  unwrap,
  toChildren,
  useUiId,
  cloneVNodeWithProps,
  computeFixedOverlayStyle,
  collectElements,
  sanitizeCssLength,
} from './shared.js';
import { RcIcon } from './icon.js';

const MenuCloseContext = createContext(/** @type {(() => void) | null} */ (null));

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

  const closeMenu = useContext(MenuCloseContext);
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
export function RcMenu(props = {}) {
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
  } = props;

  const [open, setOpen] = useState(false);
  const [overlayStyle, setOverlayStyle] = useState(/** @type {Record<string, string | number> | null} */ (null));
  const hostRef = useRef(/** @type {any} */ (null));
  const triggerWrapRef = useRef(/** @type {any} */ (null));
  const panelRef = useRef(/** @type {any} */ (null));
  const pendingFocusRef = useRef(/** @type {'first' | 'last' | null} */ (null));
  const menuId = useUiId('rc-menu');
  const menuPanelId = `${menuId}-panel`;

  const triggerVNodeDisabled = Boolean(
    trigger &&
      typeof trigger === 'object' &&
      (unwrap(trigger.props?.disabled) ||
        unwrap(trigger.props?.loading) ||
        trigger.props?.['aria-disabled'] === 'true'),
  );
  const isDisabled = Boolean(unwrap(disabled)) || triggerVNodeDisabled;
  const isOpen = open && !isDisabled;

  function focusTrigger() {
    const wrap = triggerWrapRef.current;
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
  function closeMenu(restoreFocus = false) {
    pendingFocusRef.current = null;
    setOpen(false);
    if (restoreFocus) {
      focusTrigger();
    }
  }

  /** @returns {any[]} */
  function getEnabledMenuItems() {
    if (!panelRef.current) return [];
    return collectElements(
      panelRef.current,
      (el) =>
        el.getAttribute('role') === 'menuitem' &&
        !el.disabled &&
        el.getAttribute('aria-disabled') !== 'true',
    );
  }

  /** @param {any} e */
  function isDisabledTarget(e) {
    if (isDisabled) return true;
    let node = e?.target;
    const wrap = triggerWrapRef.current;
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
  }

  /** @param {any} e */
  function handleTriggerClick(e) {
    if (isDisabledTarget(e)) return;
    if (isOpen) {
      closeMenu(false);
    } else {
      pendingFocusRef.current = 'first';
      setOpen(true);
    }
  }

  // Close if trigger becomes disabled while open
  useEffect(() => {
    if (isDisabled && open) {
      setOpen(false);
    }
  }, [isDisabled, open]);

  // Focus requested menu item upon opening
  useEffect(() => {
    if (!isOpen) return;
    const mode = pendingFocusRef.current;
    if (mode) {
      pendingFocusRef.current = null;
      const enabled = getEnabledMenuItems();
      if (enabled.length > 0) {
        const target = mode === 'last' ? enabled[enabled.length - 1] : enabled[0];
        if (target && typeof target.focus === 'function') {
          target.focus();
        }
      }
    }
  }, [isOpen]);

  // Viewport-anchored fixed positioning so menu escapes overflow:hidden cards/dialogs
  useEffect(() => {
    if (!isOpen) {
      setOverlayStyle(null);
      return;
    }
    const updatePos = () => {
      setOverlayStyle(computeFixedOverlayStyle(triggerWrapRef.current, { align }));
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
  }, [isOpen, align]);

  useEffect(() => {
    if (!isOpen || typeof document === 'undefined' || typeof document.addEventListener !== 'function') return;
    /** @param {any} e */
    function onDocMouseDown(e) {
      const host = hostRef.current;
      if (host && typeof host.contains === 'function' && !host.contains(e.target)) {
        closeMenu(false);
      }
    }
    /** @param {any} e */
    function onDocKeyDown(e) {
      if (e.key === 'Escape') {
        if (typeof e.preventDefault === 'function') e.preventDefault();
        if (typeof e.stopPropagation === 'function') e.stopPropagation();
        closeMenu(true);
      }
    }
    document.addEventListener('mousedown', onDocMouseDown);
    document.addEventListener('keydown', onDocKeyDown);
    return () => {
      if (typeof document.removeEventListener === 'function') {
        document.removeEventListener('mousedown', onDocMouseDown);
        document.removeEventListener('keydown', onDocKeyDown);
      }
    };
  }, [isOpen]);

  /** @param {any} e */
  function handlePanelKeyDown(e) {
    const key = e.key;
    if (key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      closeMenu(true);
      return;
    }
    if (key === 'Tab') {
      closeMenu(false);
      return;
    }
    if (key === 'ArrowDown' || key === 'ArrowUp' || key === 'Home' || key === 'End') {
      const enabled = getEnabledMenuItems();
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
  }

  const resolvedMinWidth = sanitizeCssLength(minWidth, { allowZero: true }) ?? '160px';

  const triggerIsVNode = Boolean(trigger && typeof trigger === 'object' && trigger.type);
  const renderedTrigger = triggerIsVNode
    ? cloneVNodeWithProps(trigger, {
        'aria-haspopup': 'menu',
        'aria-expanded': isOpen ? 'true' : 'false',
        'aria-controls': isOpen ? menuPanelId : undefined,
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
        const panel = panelRef.current;
        const focusInsidePanelOrBody =
          !activeEl ||
          activeEl === (typeof document !== 'undefined' ? document.body : null) ||
          (panel && typeof panel.contains === 'function' && panel.contains(activeEl));
        closeMenu(Boolean(focusInsidePanelOrBody));
      },
    },
    h(
      'div',
      {
        ...rest,
        ref: hostRef,
        class: cx('rc-menu-host', isOpen && 'rc-menu-open', cls, className),
      },
      h(
        'span',
        {
          ref: triggerWrapRef,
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
              pendingFocusRef.current = 'first';
              setOpen(true);
            } else if (e.key === 'ArrowUp') {
              e.preventDefault();
              pendingFocusRef.current = 'last';
              setOpen(true);
            } else if (e.key === 'Escape' && isOpen) {
              e.preventDefault();
              closeMenu(true);
            }
          },
        },
        renderedTrigger,
      ),
      isOpen
        ? h(
            'div',
            {
              ref: panelRef,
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
