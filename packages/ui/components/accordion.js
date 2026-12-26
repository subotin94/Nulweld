// @ts-check
/**
 * @nulweld/ui — RcAccordion & RcAccordionItem (`<rc-accordion>`, `<rc-accordion-item>`).
 * Zero external dependencies; browser-safe.
 */

import { h, createContext, useContext, useState, useRef } from '../../core/index.js';
import { cx, unwrap, toChildren, nextInstanceId, cloneVNodeWithProps } from './shared.js';

const AccordionContext = createContext(/** @type {any} */ (null));

/**
 * 1:1 Resolve `<rc-accordion>` container supporting `items` array or `<RcAccordionItem>` children,
 * single/multiple expansion mode, and `default` / `filled` variants.
 *
 * @param {{
 *   id?: string,
 *   items?: Array<{ id?: string, title?: any, content: any, expanded?: boolean, disabled?: boolean }>,
 *   multiple?: boolean,
 *   variant?: 'default' | 'filled',
 *   children?: any,
 *   class?: string,
 *   className?: string,
 *   [key: string]: any
 * }} [props]
 */
export function RcAccordion(props = {}) {
  const {
    id,
    items,
    multiple = false,
    variant = 'default',
    children,
    class: cls,
    className,
    ...rest
  } = props;

  const scopeRef = useRef(/** @type {string | null} */ (null));
  if (scopeRef.current === null) {
    scopeRef.current = nextInstanceId('rc-acc');
  }
  const accScope = id ? String(id) : scopeRef.current;

  const resolvedItems = unwrap(items);
  let childAccIdx = 0;
  const normalizedChildren = toChildren(children).map((child) => {
    if (child && typeof child === 'object' && child.type === RcAccordionItem) {
      const idx = childAccIdx++;
      const assignedId = child.props?.id !== undefined ? String(child.props.id) : `child-${idx}`;
      return child.props?.id !== undefined ? child : cloneVNodeWithProps(child, { id: assignedId });
    }
    return child;
  });

  const initialExpanded = () => {
    /** @type {string[]} */
    const ids = [];
    if (Array.isArray(resolvedItems)) {
      resolvedItems.forEach((item, i) => {
        if (item?.expanded) ids.push(item.id !== undefined ? String(item.id) : `item-${i}`);
      });
    }
    for (const child of normalizedChildren) {
      if (
        child &&
        typeof child === 'object' &&
        child.type === RcAccordionItem &&
        unwrap(child.props?.expanded)
      ) {
        ids.push(String(child.props.id));
      }
    }
    return multiple ? ids : ids.slice(0, 1);
  };

  const [openIds, setOpenIds] = useState(initialExpanded);

  const ctx = {
    scope: accScope,
    multiple,
    /** @param {string} itemId */
    isOpen(itemId) {
      return openIds.includes(itemId);
    },
    /** @param {string} itemId */
    toggle(itemId) {
      setOpenIds((prev) => {
        const exists = prev.includes(itemId);
        if (exists) return prev.filter((x) => x !== itemId);
        return multiple ? [...prev, itemId] : [itemId];
      });
    },
  };

  const renderedItems = Array.isArray(resolvedItems)
    ? resolvedItems.map((item, i) => {
        const itemId = item?.id !== undefined ? String(item.id) : `item-${i}`;
        const content = typeof item.content === 'function' ? item.content() : item.content;
        return h(
          RcAccordionItem,
          {
            key: itemId,
            id: itemId,
            title: item.title,
            disabled: item.disabled,
          },
          content,
        );
      })
    : [];

  return h(
    AccordionContext.Provider,
    { value: ctx },
    h(
      'rc-accordion',
      null,
      h(
        'div',
        {
          ...rest,
          id,
          class: cx('rc-accordion', variant === 'filled' && 'rc-accordion-filled', cls, className),
        },
        ...renderedItems,
        ...normalizedChildren,
      ),
    ),
  );
}

/**
 * 1:1 Resolve `<rc-accordion-item>` with animated CSS grid collapse (`0fr -> 1fr`).
 *
 * @param {{
 *   id?: string,
 *   title?: any,
 *   expanded?: boolean,
 *   disabled?: boolean,
 *   onExpandedChange?: (expanded: boolean) => void,
 *   children?: any,
 *   class?: string,
 *   className?: string,
 *   [key: string]: any
 * }} [props]
 */
export function RcAccordionItem(props = {}) {
  const {
    id,
    title = '',
    expanded,
    disabled = false,
    onExpandedChange,
    children,
    class: cls,
    className,
    ...rest
  } = props;

  const accordion = useContext(AccordionContext);
  const standaloneIdRef = useRef(/** @type {string | null} */ (null));
  if (standaloneIdRef.current === null) {
    standaloneIdRef.current = id !== undefined ? String(id) : nextInstanceId('rc-acc-item');
  }
  const itemId = id !== undefined ? String(id) : standaloneIdRef.current;
  const scopePrefix = accordion?.scope ? `${accordion.scope}-${itemId}` : itemId;
  const headerId = `${scopePrefix}-header`;
  const bodyId = `${scopePrefix}-body`;

  const [localExpanded, setLocalExpanded] = useState(Boolean(unwrap(expanded)));
  const isDisabled = Boolean(unwrap(disabled));

  const isExpanded =
    accordion && expanded === undefined
      ? accordion.isOpen(itemId)
      : expanded !== undefined && typeof onExpandedChange === 'function'
        ? Boolean(unwrap(expanded))
        : accordion
          ? accordion.isOpen(itemId)
          : localExpanded;

  function handleToggle() {
    if (isDisabled) return;
    const next = !isExpanded;
    if (accordion) {
      accordion.toggle(itemId);
    } else {
      setLocalExpanded(next);
    }
    if (typeof onExpandedChange === 'function') {
      onExpandedChange(next);
    }
  }

  return h(
    'rc-accordion-item',
    {
      ...rest,
      class: cx(
        'rc-accordion-item',
        isExpanded && 'rc-accordion-item-expanded',
        isDisabled && 'rc-accordion-item-disabled',
        cls,
        className,
      ),
    },
    h(
      'button',
      {
        id: headerId,
        class: 'rc-accordion-header',
        type: 'button',
        disabled: isDisabled,
        'aria-expanded': isExpanded ? 'true' : 'false',
        'aria-controls': bodyId,
        'aria-disabled': isDisabled ? 'true' : undefined,
        onClick: handleToggle,
      },
      h('span', { class: 'rc-accordion-title' }, title),
      h(
        'span',
        { class: 'rc-accordion-icon', 'aria-hidden': 'true' },
        h(
          'svg',
          { width: '16', height: '16', viewBox: '0 0 16 16', fill: 'none' },
          h('path', {
            d: 'M4 6L8 10L12 6',
            stroke: 'currentColor',
            'stroke-width': '1.5',
            'stroke-linecap': 'round',
            'stroke-linejoin': 'round',
          }),
        ),
      ),
    ),
    h(
      'div',
      {
        id: bodyId,
        class: 'rc-accordion-body',
        role: 'region',
        'aria-labelledby': headerId,
        inert: !isExpanded ? true : undefined,
      },
      h(
        'div',
        { class: 'rc-accordion-content' },
        h('div', { class: 'rc-accordion-inner' }, ...toChildren(children)),
      ),
    ),
  );
}
