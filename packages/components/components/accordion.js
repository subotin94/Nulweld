// @ts-check
/**
 * @nulweld/components — NcAccordion & NcAccordionItem (`<nc-accordion>`, `<nc-accordion-item>`).
 * Zero external dependencies; browser-safe.
 */

import { h, Component, signal, createContext, getContext } from '../../core/index.js';
import { cx, unwrap, isSignalLike, toChildren, createUiId, cloneVNodeWithProps, collectElements } from './shared.js';

const AccordionContext = createContext(/** @type {any} */ (null));

/**
 * Nulweld `<nc-accordion>` container supporting `items` array or `<NcAccordionItem>` children,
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
export class NcAccordion extends Component {
  /** @type {{ current: any }} */
  hostRef = { current: null };
  generatedScope = createUiId('nc-acc');
  openIds = signal(/** @type {string[]} */ ([]));

  onInit() {
    const { items, multiple = false, children } = this.props || {};
    const resolvedItems = unwrap(items);
    let childAccIdx = 0;
    const normalizedChildren = toChildren(children).map((child) => {
      if (child && typeof child === 'object' && child.type === NcAccordionItem) {
        const idx = childAccIdx++;
        const assignedId = child.props?.id !== undefined ? String(child.props.id) : `child-${idx}`;
        return child.props?.id !== undefined ? child : cloneVNodeWithProps(child, { id: assignedId });
      }
      return child;
    });
    /** @type {string[]} */
    const ids = [];
    const validItems = Array.isArray(resolvedItems)
      ? resolvedItems.filter((item) => item && typeof item === 'object')
      : [];
    validItems.forEach((item, i) => {
      if (item.expanded) ids.push(item.id !== undefined ? String(item.id) : `item-${i}`);
    });
    for (const child of normalizedChildren) {
      if (child && typeof child === 'object' && child.type === NcAccordionItem) {
        const childExpandedProp = child.props?.expanded;
        const isChildControlled =
          childExpandedProp !== undefined &&
          (isSignalLike(childExpandedProp) || typeof child.props?.onExpandedChange === 'function');
        if (!isChildControlled && unwrap(childExpandedProp)) {
          ids.push(String(child.props.id));
        }
      }
    }
    this.openIds.value = multiple ? ids : ids.slice(0, 1);
  }

  /** @param {Record<string, { previousValue: any, currentValue: any }>} changes */
  onChanges(changes) {
    if (changes?.multiple && !changes.multiple.currentValue) {
      const prev = this.openIds.peek();
      if (prev.length > 1) {
        this.openIds.value = prev.slice(0, 1);
      }
    }
  }

  render() {
    const {
      id,
      items,
      multiple = false,
      variant = 'default',
      children,
      class: cls,
      className,
      ...rest
    } = this.props || {};

    const accScope = id ? String(id) : this.generatedScope;
    const resolvedItems = unwrap(items);
    let childAccIdx = 0;
    const normalizedChildren = toChildren(children).map((child) => {
      if (child && typeof child === 'object' && child.type === NcAccordionItem) {
        const idx = childAccIdx++;
        const assignedId = child.props?.id !== undefined ? String(child.props.id) : `child-${idx}`;
        return child.props?.id !== undefined ? child : cloneVNodeWithProps(child, { id: assignedId });
      }
      return child;
    });

    const currentOpen = this.openIds.value;
    const ctx = {
      scope: accScope,
      multiple,
      /** @param {string} itemId */
      isOpen: (itemId) => currentOpen.includes(itemId),
      /** @param {string} itemId */
      toggle: (itemId) => {
        const prev = this.openIds.peek();
        const exists = prev.includes(itemId);
        if (exists) {
          this.openIds.value = prev.filter((x) => x !== itemId);
        } else {
          this.openIds.value = multiple ? [...prev, itemId] : [itemId];
        }
      },
      /**
       * WAI-ARIA APG accordion header keyboard navigation (ArrowDown, ArrowUp, Home, End),
       * scoped strictly to this accordion instance so nested accordions never cross-focus.
       * @param {any} currentHeader
       * @param {any} event
       */
      handleHeaderKeyDown: (currentHeader, event) => {
        if (event.ctrlKey || event.metaKey || event.altKey) return;
        const key = event.key;
        if (key !== 'ArrowDown' && key !== 'ArrowUp' && key !== 'Home' && key !== 'End') return;
        const root = this.hostRef.current;
        if (!root) return;
        const headers = collectElements(
          root,
          (el) =>
            el.tagName === 'BUTTON' &&
            el.getAttribute('data-accordion-scope') === accScope &&
            !el.disabled &&
            el.getAttribute('aria-disabled') !== 'true',
        );
        if (headers.length === 0) return;
        const pos = headers.indexOf(currentHeader);
        let targetIdx = 0;
        if (key === 'ArrowDown') {
          targetIdx = pos >= 0 ? (pos + 1) % headers.length : 0;
        } else if (key === 'ArrowUp') {
          targetIdx = pos >= 0 ? (pos - 1 + headers.length) % headers.length : headers.length - 1;
        } else if (key === 'Home') {
          targetIdx = 0;
        } else if (key === 'End') {
          targetIdx = headers.length - 1;
        }
        const target = headers[targetIdx];
        if (target && typeof target.focus === 'function') {
          if (typeof event.preventDefault === 'function') event.preventDefault();
          if (typeof event.stopPropagation === 'function') event.stopPropagation();
          target.focus();
        }
      },
    };

    const renderedItems = Array.isArray(resolvedItems)
      ? resolvedItems
          .filter((item) => item && typeof item === 'object')
          .map((item, i) => {
            const itemId = item.id !== undefined ? String(item.id) : `item-${i}`;
            const content = typeof item.content === 'function' ? item.content() : item.content;
            return h(
              NcAccordionItem,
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
        'nc-accordion',
        null,
        h(
          'div',
          {
            ...rest,
            ref: this.hostRef,
            id,
            class: cx('nc-accordion', variant === 'filled' && 'nc-accordion-filled', cls, className),
          },
          ...renderedItems,
          ...normalizedChildren,
        ),
      ),
    );
  }
}

/**
 * Nulweld `<nc-accordion-item>` with animated CSS grid collapse (`0fr -> 1fr`).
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
export class NcAccordionItem extends Component {
  generatedItemId = createUiId('nc-acc-item');
  localExpanded = signal(false);

  onInit() {
    this.localExpanded.value = Boolean(unwrap((this.props || {}).expanded));
  }

  /** @param {Record<string, { previousValue: unknown, currentValue: unknown }>} changes */
  onChanges(changes) {
    if (
      changes?.expanded &&
      changes.expanded.currentValue !== undefined &&
      !isSignalLike(changes.expanded.currentValue)
    ) {
      this.localExpanded.value = Boolean(changes.expanded.currentValue);
    }
  }

  render() {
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
    } = this.props || {};

    const accordion = getContext(AccordionContext);
    const itemId = id !== undefined ? String(id) : this.generatedItemId;
    const scopePrefix = accordion?.scope ? `${accordion.scope}-${itemId}` : itemId;
    const headerId = `${scopePrefix}-header`;
    const bodyId = `${scopePrefix}-body`;

    const isDisabled = Boolean(unwrap(disabled));
    const isControlled =
      expanded !== undefined && (isSignalLike(expanded) || typeof onExpandedChange === 'function');

    const isExpanded = isControlled
      ? Boolean(unwrap(expanded))
      : accordion
        ? accordion.isOpen(itemId)
        : this.localExpanded.value;

    const handleToggle = () => {
      if (isDisabled) return;
      const next = !isExpanded;
      if (!isControlled) {
        if (accordion) {
          accordion.toggle(itemId);
        } else {
          this.localExpanded.value = next;
        }
      }
      if (typeof onExpandedChange === 'function') {
        onExpandedChange(next);
      }
    };

    return h(
      'nc-accordion-item',
      {
        ...rest,
        class: cx(
          'nc-accordion-item',
          isExpanded && 'nc-accordion-item-expanded',
          isDisabled && 'nc-accordion-item-disabled',
          cls,
          className,
        ),
      },
      h(
        'button',
        {
          id: headerId,
          class: 'nc-accordion-header',
          type: 'button',
          'data-accordion-scope': accordion?.scope || undefined,
          disabled: isDisabled,
          'aria-expanded': isExpanded ? 'true' : 'false',
          'aria-controls': bodyId,
          'aria-disabled': isDisabled ? 'true' : undefined,
          onClick: handleToggle,
          onKeyDown: accordion
            ? (/** @type {any} */ e) => accordion.handleHeaderKeyDown(e.currentTarget, e)
            : undefined,
        },
        h('span', { class: 'nc-accordion-title' }, title),
        h(
          'span',
          { class: 'nc-accordion-icon', 'aria-hidden': 'true' },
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
          class: 'nc-accordion-body',
          role: 'region',
          'aria-labelledby': headerId,
          inert: !isExpanded ? true : undefined,
        },
        h(
          'div',
          { class: 'nc-accordion-content' },
          h('div', { class: 'nc-accordion-inner' }, ...toChildren(children)),
        ),
      ),
    );
  }
}
