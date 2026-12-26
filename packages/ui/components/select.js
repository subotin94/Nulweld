// @ts-check
/**
 * `RcSelect` & `RcOption` (`<rc-select>`, `<rc-option>`).
 */

import { h, useState, useEffect, useRef, useContext } from '../../core/index.js';
import {
  cx,
  unwrap,
  toChildren,
  valuesEqual,
  useUiId,
  computeFixedOverlayStyle,
  FieldContext,
} from './shared.js';

/**
 * Declarative option child for `<RcSelect>` (optional alternative to `options` array prop).
 *
 * @param {{ value: any, label?: string, disabled?: boolean, iconClass?: string, children?: any }} props
 */
export function RcOption(props = {}) {
  return h('rc-option', { style: 'display:none', 'data-value': props.value }, ...toChildren(props.children));
}

/**
 * 1:1 Resolve `<rc-select>` custom dropdown with keyboard navigation, outside-click close,
 * optional search filter, multi-select support, and `onChange(value, event)` signature.
 *
 * @param {{
 *   id?: string,
 *   value?: any,
 *   options?: Array<{ value: any, label: any, disabled?: boolean, iconClass?: string }>,
 *   placeholder?: string,
 *   searchable?: boolean,
 *   searchPlaceholder?: string,
 *   multiple?: boolean,
 *   loading?: boolean,
 *   status?: 'default' | 'success' | 'warning' | 'danger',
 *   size?: 'sm' | 'md' | 'lg',
 *   disabled?: boolean,
 *   onChange?: (value: any, event: any) => void,
 *   onSearch?: (query: string) => void,
 *   children?: any,
 *   class?: string,
 *   className?: string,
 *   [key: string]: any
 * }} [props]
 */
export function RcSelect(props = {}) {
  const {
    id,
    value,
    options,
    placeholder = 'Select\u2026',
    searchable = false,
    searchPlaceholder = 'Search...',
    multiple = false,
    loading = false,
    status = 'default',
    size = 'md',
    disabled = false,
    onChange,
    onSearch,
    children,
    class: cls,
    className,
    ...rest
  } = props;

  const field = useContext(FieldContext);
  const [open, setOpen] = useState(false);
  const [focused, setFocused] = useState(false);
  const [activeIndex, setActiveIndex] = useState(-1);
  const [searchQuery, setSearchQuery] = useState('');
  const [overlayStyle, setOverlayStyle] = useState(/** @type {Record<string, string | number> | null} */ (null));
  const hostRef = useRef(/** @type {any} */ (null));
  const triggerRef = useRef(/** @type {any} */ (null));
  const searchRef = useRef(/** @type {any} */ (null));
  const fallbackId = useUiId('rc-select');

  const isDisabled = Boolean(unwrap(disabled));
  const isOpen = open && !isDisabled;
  const resolvedValue = unwrap(value);
  const resolvedId = id ?? field?.forId;
  const baseId = resolvedId ? String(resolvedId) : fallbackId;
  const listboxId = `${baseId}-listbox`;
  const effectiveStatus =
    status && status !== 'default'
      ? status
      : field?.invalid || field?.error
        ? 'danger'
        : field?.warningHint
          ? 'warning'
          : field?.successHint
            ? 'success'
            : 'default';
  /** @param {number} idx */
  const getOptionId = (idx) => `${baseId}-option-${idx}`;

  const rawOptions = unwrap(options);
  /** @type {Array<{ value: any, label: string, disabled?: boolean, iconClass?: string }>} */
  const allOptions = [];
  if (Array.isArray(rawOptions)) {
    for (const opt of rawOptions) {
      if (opt && typeof opt === 'object') {
        allOptions.push({
          value: opt.value,
          label: opt.label !== undefined ? String(opt.label) : String(opt.value ?? ''),
          disabled: Boolean(opt.disabled),
          iconClass: opt.iconClass || '',
        });
      }
    }
  }
  for (const child of toChildren(children)) {
    if (child && typeof child === 'object' && child.type === RcOption) {
      const p = child.props || {};
      const childText = toChildren(p.children ?? child.children)
        .filter((c) => typeof c === 'string' || typeof c === 'number')
        .join('')
        .trim();
      allOptions.push({
        value: p.value,
        label: p.label || childText || String(p.value ?? ''),
        disabled: Boolean(p.disabled),
        iconClass: p.iconClass || '',
      });
    }
  }

  const visibleOptions =
    searchable && searchQuery
      ? allOptions.filter((o) => o.label.toLowerCase().includes(searchQuery.toLowerCase()))
      : allOptions;

  /** @param {any} val */
  function isSelected(val) {
    if (multiple) {
      return Array.isArray(resolvedValue) && resolvedValue.some((v) => valuesEqual(v, val));
    }
    return valuesEqual(resolvedValue, val);
  }

  const selectedOption = !multiple
    ? allOptions.find((o) => valuesEqual(o.value, resolvedValue))
    : undefined;

  let hasValue = false;
  let displayValue = '';
  if (multiple) {
    const arr = Array.isArray(resolvedValue) ? resolvedValue : [];
    hasValue = arr.length > 0;
    if (hasValue) {
      displayValue = allOptions
        .filter((o) => arr.some((v) => valuesEqual(v, o.value)))
        .map((o) => o.label)
        .join(', ');
    }
  } else if (selectedOption) {
    hasValue = true;
    displayValue = selectedOption.label;
  } else if (resolvedValue !== null && resolvedValue !== undefined && resolvedValue !== '') {
    hasValue = true;
    displayValue = String(resolvedValue);
  }

  useEffect(() => {
    if (isDisabled && open) {
      setOpen(false);
      setSearchQuery('');
      setActiveIndex(-1);
    }
  }, [isDisabled, open]);

  useEffect(() => {
    if (!isOpen || typeof document === 'undefined' || typeof document.addEventListener !== 'function') return;
    /** @param {any} e */
    function onDocMouseDown(e) {
      const host = hostRef.current;
      if (host && typeof host.contains === 'function' && !host.contains(e.target)) {
        setOpen(false);
        setSearchQuery('');
        setActiveIndex(-1);
      }
    }
    document.addEventListener('mousedown', onDocMouseDown);
    return () => {
      if (typeof document.removeEventListener === 'function') {
        document.removeEventListener('mousedown', onDocMouseDown);
      }
    };
  }, [isOpen]);

  useEffect(() => {
    if (!isOpen) {
      setOverlayStyle(null);
      return;
    }
    const updatePos = () => {
      setOverlayStyle(computeFixedOverlayStyle(triggerRef.current, { matchWidth: true }));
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
  }, [isOpen]);

  useEffect(() => {
    if (isOpen && searchable && searchRef.current && typeof searchRef.current.focus === 'function') {
      searchRef.current.focus();
    }
  }, [isOpen, searchable]);

  function focusTrigger() {
    if (triggerRef.current && typeof triggerRef.current.focus === 'function') {
      triggerRef.current.focus();
    }
  }

  function openPanel() {
    if (isDisabled || open) return;
    const selectedIdx = allOptions.findIndex((o) => !o.disabled && isSelected(o.value));
    const firstEnabled = allOptions.findIndex((o) => !o.disabled);
    setActiveIndex(selectedIdx >= 0 ? selectedIdx : firstEnabled);
    setSearchQuery('');
    setOpen(true);
  }

  /** @param {boolean} [restoreFocus=false] */
  function closePanel(restoreFocus = false) {
    if (!open) return;
    setOpen(false);
    setSearchQuery('');
    setActiveIndex(-1);
    if (restoreFocus) {
      focusTrigger();
    }
  }

  function togglePanel() {
    if (isDisabled) return;
    if (open) closePanel(false);
    else openPanel();
  }

  /**
   * @param {any} optValue
   * @param {any} event
   */
  function selectOption(optValue, event) {
    if (isDisabled) return;
    let nextValue;
    if (multiple) {
      const arr = Array.isArray(resolvedValue) ? [...resolvedValue] : [];
      const idx = arr.findIndex((v) => valuesEqual(v, optValue));
      if (idx >= 0) arr.splice(idx, 1);
      else arr.push(optValue);
      nextValue = arr;
    } else {
      nextValue = optValue;
      closePanel(true);
    }
    if (typeof onChange === 'function') {
      onChange(nextValue, event);
    }
  }

  const effectiveActiveIndex =
    activeIndex >= 0 && activeIndex < visibleOptions.length && !visibleOptions[activeIndex]?.disabled
      ? activeIndex
      : -1;

  useEffect(() => {
    if (isOpen && activeIndex >= visibleOptions.length) {
      setActiveIndex(visibleOptions.findIndex((o) => !o.disabled));
    }
  }, [isOpen, activeIndex, visibleOptions.length]);

  const activeOption =
    isOpen && effectiveActiveIndex >= 0 ? visibleOptions[effectiveActiveIndex] : null;
  const activeOptionId = activeOption ? getOptionId(effectiveActiveIndex) : undefined;

  /** @param {any} event */
  function handleKeyDown(event) {
    if (isDisabled) return;
    const key = event.key;
    const isSearchTarget =
      event?.target === searchRef.current ||
      Boolean(
        event?.target?.className && String(event.target.className).includes('rc-select-search-input'),
      );

    if (key === ' ' || key === 'Space' || key === 'Spacebar') {
      if (isSearchTarget) {
        return;
      }
      event.preventDefault();
      if (!isOpen) {
        openPanel();
      } else if (activeOption) {
        selectOption(activeOption.value, event);
      }
      return;
    }

    if (key === 'Enter') {
      event.preventDefault();
      if (!isOpen) {
        openPanel();
      } else if (activeOption) {
        selectOption(activeOption.value, event);
      }
      return;
    }

    if (key === 'ArrowDown') {
      event.preventDefault();
      if (!isOpen) {
        openPanel();
      } else {
        const start = effectiveActiveIndex < 0 ? 0 : effectiveActiveIndex + 1;
        for (let i = start; i < visibleOptions.length; i++) {
          if (!visibleOptions[i].disabled) {
            setActiveIndex(i);
            break;
          }
        }
      }
      return;
    }

    if (key === 'ArrowUp') {
      event.preventDefault();
      if (!isOpen) {
        openPanel();
      } else {
        const start =
          effectiveActiveIndex < 0 || effectiveActiveIndex >= visibleOptions.length
            ? visibleOptions.length - 1
            : effectiveActiveIndex - 1;
        for (let i = start; i >= 0; i--) {
          if (!visibleOptions[i].disabled) {
            setActiveIndex(i);
            break;
          }
        }
      }
      return;
    }

    if (key === 'Home' && isOpen && !isSearchTarget) {
      event.preventDefault();
      const firstEnabled = visibleOptions.findIndex((o) => !o.disabled);
      if (firstEnabled >= 0) setActiveIndex(firstEnabled);
      return;
    }

    if (key === 'End' && isOpen && !isSearchTarget) {
      event.preventDefault();
      for (let i = visibleOptions.length - 1; i >= 0; i--) {
        if (!visibleOptions[i].disabled) {
          setActiveIndex(i);
          break;
        }
      }
      return;
    }

    if (key === 'Escape') {
      if (isOpen) {
        event.preventDefault();
        event.stopPropagation();
        closePanel(true);
      }
      return;
    }

    if (key === 'Tab' && isOpen) {
      closePanel(false);
    }
  }

  return h(
    'div',
    {
      ref: hostRef,
      class: cx('rc-select-host', isOpen && 'rc-select-host-open', cls, className),
      onKeyDown: handleKeyDown,
    },
    h(
      'rc-select',
      {
        ...rest,
        ref: triggerRef,
        id: resolvedId,
        role: 'combobox',
        tabindex: isDisabled ? -1 : 0,
        'aria-haspopup': 'listbox',
        'aria-expanded': isOpen ? 'true' : 'false',
        'aria-controls': isOpen ? listboxId : undefined,
        'aria-activedescendant': isOpen ? activeOptionId : undefined,
        'aria-labelledby':
          rest['aria-labelledby'] ?? (rest['aria-label'] ? undefined : field?.labelId),
        'aria-describedby': rest['aria-describedby'] ?? field?.describedById,
        'aria-disabled': isDisabled ? 'true' : undefined,
        'aria-invalid':
          rest['aria-invalid'] ?? (effectiveStatus === 'danger' || field?.invalid ? 'true' : undefined),
        class: cx(
          'rc-select',
          `rc-select-${size}`,
          isOpen && 'rc-select-open',
          isDisabled && 'rc-select-disabled',
          focused && 'rc-select-focused',
          effectiveStatus && effectiveStatus !== 'default' && `rc-select-${effectiveStatus}`,
        ),
        onClick: togglePanel,
        onFocus: () => setFocused(true),
        onBlur: () => setFocused(false),
      },
      h(
        'span',
        { class: cx('rc-select-value', !hasValue && 'rc-select-placeholder') },
        selectedOption?.iconClass
          ? h('span', { class: cx('rc-select-option-icon', selectedOption.iconClass) })
          : null,
        displayValue || placeholder,
      ),
      h(
        'span',
        {
          class: cx('rc-select-arrow', isOpen && 'rc-select-arrow-open'),
          'aria-hidden': 'true',
        },
        h(
          'svg',
          { width: '12', height: '12', viewBox: '0 0 12 12', fill: 'none' },
          h('path', {
            d: 'M2 4L6 8L10 4',
            stroke: 'currentColor',
            'stroke-width': '1.5',
            'stroke-linecap': 'round',
            'stroke-linejoin': 'round',
          }),
        ),
      ),
    ),
    isOpen
      ? h(
          'div',
          {
            class: cx(
              'rc-select-panel',
              'rc-select-overlay-panel',
              overlayStyle && 'rc-overlay-fixed',
              searchable && 'rc-select-panel-searchable',
            ),
            style: overlayStyle || undefined,
            onClick: (/** @type {any} */ e) => e.stopPropagation(),
          },
          searchable
            ? h(
                'div',
                { class: 'rc-select-search-wrapper' },
                h(
                  'svg',
                  {
                    class: 'rc-select-search-icon',
                    width: '14',
                    height: '14',
                    viewBox: '0 0 14 14',
                    fill: 'none',
                    'aria-hidden': 'true',
                  },
                  h('circle', { cx: '6', cy: '6', r: '4.5', stroke: 'currentColor', 'stroke-width': '1.3' }),
                  h('path', {
                    d: 'M9 9L13 13',
                    stroke: 'currentColor',
                    'stroke-width': '1.3',
                    'stroke-linecap': 'round',
                  }),
                ),
                h('input', {
                  ref: searchRef,
                  type: 'text',
                  class: 'rc-select-search-input',
                  placeholder: searchPlaceholder,
                  'aria-label': searchPlaceholder,
                  'aria-autocomplete': 'list',
                  'aria-controls': listboxId,
                  'aria-activedescendant': activeOptionId,
                  value: searchQuery,
                  onInput: (/** @type {any} */ e) => {
                    const q = String(e?.target?.value ?? '');
                    setSearchQuery(q);
                    const nextVisible = q
                      ? allOptions.filter((o) => o.label.toLowerCase().includes(q.toLowerCase()))
                      : allOptions;
                    setActiveIndex(nextVisible.findIndex((o) => !o.disabled));
                    if (typeof onSearch === 'function') onSearch(q);
                  },
                  onClick: (/** @type {any} */ e) => e.stopPropagation(),
                }),
                loading ? h('div', { class: 'rc-select-loading-spinner' }) : null,
              )
            : null,
          h(
            'div',
            {
              id: listboxId,
              class: 'rc-select-options',
              role: 'listbox',
              'aria-multiselectable': multiple ? 'true' : undefined,
            },
            ...visibleOptions.map((opt, idx) => {
              const selected = isSelected(opt.value);
              return h(
                'div',
                {
                  key: `${idx}-${String(opt.value)}`,
                  id: getOptionId(idx),
                  class: cx(
                    'rc-select-option',
                    selected && 'rc-select-option-selected',
                    opt.disabled && 'rc-select-option-disabled',
                    idx === effectiveActiveIndex && 'rc-select-option-active',
                  ),
                  role: 'option',
                  'aria-selected': selected ? 'true' : 'false',
                  'aria-disabled': opt.disabled ? 'true' : undefined,
                  onMouseDown: (/** @type {any} */ e) => e.preventDefault(),
                  onClick: (/** @type {any} */ e) => {
                    e.stopPropagation();
                    if (!opt.disabled) selectOption(opt.value, e);
                  },
                },
                multiple
                  ? h(
                      'rc-checkbox',
                      { 'aria-hidden': 'true' },
                      h(
                        'span',
                        {
                          class: cx(
                            'rc-checkbox',
                            'rc-checkbox-sm',
                            selected && 'rc-checkbox-checked',
                            opt.disabled && 'rc-checkbox-disabled',
                          ),
                        },
                        h(
                          'span',
                          { class: 'rc-checkbox-box' },
                          selected
                            ? h(
                                'svg',
                                {
                                  class: 'rc-checkbox-icon',
                                  width: '10',
                                  height: '10',
                                  viewBox: '0 0 10 10',
                                  fill: 'none',
                                },
                                h('path', {
                                  d: 'M1.5 5L3.75 7.5L8.5 2.5',
                                  stroke: 'currentColor',
                                  'stroke-width': '1.75',
                                  'stroke-linecap': 'round',
                                  'stroke-linejoin': 'round',
                                }),
                              )
                            : null,
                        ),
                      ),
                    )
                  : null,
                opt.iconClass
                  ? h('span', { class: cx('rc-select-option-icon', opt.iconClass) })
                  : null,
                h('span', { class: 'rc-select-option-label' }, opt.label),
              );
            }),
            !loading && visibleOptions.length === 0
              ? h(
                  'div',
                  { class: 'rc-select-no-options' },
                  searchQuery ? 'No matching options' : 'No options available',
                )
              : null,
          ),
        )
      : null,
  );
}
