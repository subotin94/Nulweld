// @ts-check
/**
 * `NcSelect` & `NcOption` (`<nc-select>`, `<nc-option>`).
 */

import { h, Component, signal, computed, effect, batch, getContext } from '../../core/index.js';
import {
  cx,
  unwrap,
  toChildren,
  valuesEqual,
  createUiId,
  computeFixedOverlayStyle,
  FieldContext,
  scrollActiveOptionIntoView,
} from './shared.js';

/**
 * Declarative option child for `<NcSelect>` (optional alternative to `options` array prop).
 *
 * @param {{ value: any, label?: string, disabled?: boolean, iconClass?: string, children?: any }} props
 */
export function NcOption(props = {}) {
  return h('nc-option', { style: 'display:none', 'data-value': props.value }, ...toChildren(props.children));
}

/**
 * Nulweld `<nc-select>` custom dropdown with keyboard navigation, outside-click close,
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
 *   onClick?: (event: MouseEvent) => void,
 *   onFocus?: (event: FocusEvent) => void,
 *   onBlur?: (event: FocusEvent) => void,
 *   children?: any,
 *   class?: string,
 *   className?: string,
 *   [key: string]: any
 * }} [props]
 */
export class NcSelect extends Component {
  open = signal(false);
  focused = signal(false);
  searchFocused = signal(false);
  activeIndex = signal(-1);
  searchQuery = signal('');
  overlayStyle = signal(/** @type {Record<string, string | number> | null} */ (null));
  /** @type {{ current: any }} */
  hostRef = { current: null };
  /** @type {{ current: any }} */
  triggerRef = { current: null };
  /** @type {{ current: any }} */
  searchRef = { current: null };
  fallbackId = createUiId('nc-select');
  _wasOpen = false;
  _lastVisibleCount = 0;
  _lastFirstEnabled = -1;
  isDisabledSignal = computed(() => Boolean(unwrap((this.props || {}).disabled ?? false)));
  isOpenSignal = computed(() => this.open.value && !this.isDisabledSignal.value);

  _syncPostCommit() {
    const props = this.props || {};
    const isDisabled = Boolean(unwrap(props.disabled ?? false));
    const isOpen = this.open.peek() && !isDisabled;
    const searchable = Boolean(props.searchable);
    if (isOpen && !this._wasOpen && searchable && this.searchRef.current && typeof this.searchRef.current.focus === 'function') {
      this.searchRef.current.focus();
    }
    this._wasOpen = isOpen;
    if (isOpen && this.activeIndex.peek() >= this._lastVisibleCount) {
      this.activeIndex.value = this._lastFirstEnabled;
    }
  }

  afterViewInit() {
    const disposeDisabled = effect(() => {
      if (this.isDisabledSignal.value && this.open.value) {
        batch(() => {
          this.open.value = false;
          this.searchFocused.value = false;
          this.searchQuery.value = '';
          this.activeIndex.value = -1;
        });
      }
    });
    const disposeOutside = effect(() => {
      if (!this.isOpenSignal.value || typeof document === 'undefined' || typeof document.addEventListener !== 'function') return;
      /** @param {any} e */
      const onDocMouseDown = (e) => {
        const host = this.hostRef.current;
        if (host && typeof host.contains === 'function' && !host.contains(e.target)) {
          batch(() => {
            this.open.value = false;
            this.searchFocused.value = false;
            this.searchQuery.value = '';
            this.activeIndex.value = -1;
          });
        }
      };
      document.addEventListener('mousedown', onDocMouseDown);
      return () => {
        if (typeof document.removeEventListener === 'function') {
          document.removeEventListener('mousedown', onDocMouseDown);
        }
      };
    });
    const disposePos = effect(() => {
      if (!this.isOpenSignal.value) {
        this.overlayStyle.value = null;
        return;
      }
      const updatePos = () => {
        this.overlayStyle.value = computeFixedOverlayStyle(this.triggerRef.current, { matchWidth: true });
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
      disposePos();
      disposeOutside();
      disposeDisabled();
    };
  }

  afterViewChecked() {
    this._syncPostCommit();
    if (this._scrollActiveOnCommit) {
      this._scrollActiveOnCommit = false;
      if (this.open.peek()) scrollActiveOptionIntoView(this.hostRef.current);
    }
  }

  render() {
    const {
      id,
      name,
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
      required,
      onChange,
      onSearch,
      onClick,
      onFocus,
      onBlur,
      children,
      class: cls,
      className,
      ...rest
    } = this.props || {};

    const field = getContext(FieldContext);
    const open = this.open.value;
    const focused = this.focused.value;
    const isSearchFocused = this.searchFocused.value;
    const activeIndex = this.activeIndex.value;
    const searchQuery = this.searchQuery.value;
    const overlayStyle = this.overlayStyle.value;

    const isDisabled = Boolean(unwrap(disabled));
    const isLoading = Boolean(unwrap(loading));
    const isRequired = required !== undefined ? Boolean(unwrap(required)) : Boolean(field?.required);
    const isOpen = open && !isDisabled;
    const resolvedValue = unwrap(value);
    const resolvedId = id ?? field?.forId;
    const baseId = resolvedId ? String(resolvedId) : this.fallbackId;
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
      if (child && typeof child === 'object' && child.type === NcOption) {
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
    this._lastVisibleCount = visibleOptions.length;
    this._lastFirstEnabled = visibleOptions.findIndex((o) => !o.disabled);

    /** @param {any} val */
    const isSelected = (val) => {
      if (multiple) {
        return Array.isArray(resolvedValue) && resolvedValue.some((v) => valuesEqual(v, val));
      }
      return valuesEqual(resolvedValue, val);
    };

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

    const focusTrigger = () => {
      if (this.triggerRef.current && typeof this.triggerRef.current.focus === 'function') {
        this.triggerRef.current.focus();
      }
    };

    const openPanel = () => {
      if (isDisabled || this.open.peek()) return;
      const selectedIdx = allOptions.findIndex((o) => !o.disabled && isSelected(o.value));
      const firstEnabled = allOptions.findIndex((o) => !o.disabled);
      batch(() => {
        this.activeIndex.value = selectedIdx >= 0 ? selectedIdx : firstEnabled;
        this.searchQuery.value = '';
        this.searchFocused.value = Boolean(searchable);
        this.open.value = true;
      });
    };

    /** @param {boolean} [restoreFocus=false] */
    const closePanel = (restoreFocus = false) => {
      if (!this.open.peek()) return;
      batch(() => {
        this.open.value = false;
        this.searchFocused.value = false;
        this.searchQuery.value = '';
        this.activeIndex.value = -1;
      });
      if (restoreFocus) {
        focusTrigger();
      }
    };

    const togglePanel = () => {
      if (isDisabled) return;
      if (this.open.peek()) closePanel(false);
      else openPanel();
    };

    /**
     * @param {any} optValue
     * @param {any} event
     */
    const selectOption = (optValue, event) => {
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
    };

    const effectiveActiveIndex =
      activeIndex >= 0 && activeIndex < visibleOptions.length && !visibleOptions[activeIndex]?.disabled
        ? activeIndex
        : -1;

    const activeOption =
      isOpen && effectiveActiveIndex >= 0 ? visibleOptions[effectiveActiveIndex] : null;
    const activeOptionId = activeOption ? getOptionId(effectiveActiveIndex) : undefined;

    /** @param {any} event */
    const handleKeyDown = (event) => {
      if (isDisabled) return;
      const key = event.key;
      const isSearchTarget =
        event?.target === this.searchRef.current ||
        Boolean(
          event?.target?.className && String(event.target.className).includes('nc-select-search-input'),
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

      if (key === 'ArrowDown' || key === 'ArrowUp' || key === 'Home' || key === 'End') {
        // Keyboard navigation only: hovering must never scroll the list under the pointer.
        this._scrollActiveOnCommit = true;
      }
      if (key === 'ArrowDown') {
        event.preventDefault();
        if (!isOpen) {
          openPanel();
        } else {
          const start = effectiveActiveIndex < 0 ? 0 : effectiveActiveIndex + 1;
          for (let i = start; i < visibleOptions.length; i++) {
            if (!visibleOptions[i].disabled) {
              this.activeIndex.value = i;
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
              this.activeIndex.value = i;
              break;
            }
          }
        }
        return;
      }

      if (key === 'Home' && isOpen && !isSearchTarget) {
        event.preventDefault();
        const firstEnabled = visibleOptions.findIndex((o) => !o.disabled);
        if (firstEnabled >= 0) this.activeIndex.value = firstEnabled;
        return;
      }

      if (key === 'End' && isOpen && !isSearchTarget) {
        event.preventDefault();
        for (let i = visibleOptions.length - 1; i >= 0; i--) {
          if (!visibleOptions[i].disabled) {
            this.activeIndex.value = i;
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
        if (isSearchTarget) {
          focusTrigger();
        }
        closePanel(false);
      }
    };

    const hiddenInputs = name
      ? multiple && Array.isArray(resolvedValue)
        ? resolvedValue.map((v, idx) =>
            h('input', {
              key: `hidden-${idx}-${String(v ?? '')}`,
              type: 'hidden',
              name,
              value: v === null || v === undefined ? '' : String(v),
              disabled: isDisabled,
            }),
          )
        : [
            h('input', {
              type: 'hidden',
              name,
              value: resolvedValue === null || resolvedValue === undefined ? '' : String(resolvedValue),
              disabled: isDisabled,
            }),
          ]
      : [];

    return h(
      'div',
      {
        ref: this.hostRef,
        class: cx('nc-select-host', isOpen && 'nc-select-host-open', cls, className),
        onKeyDown: handleKeyDown,
      },
      ...hiddenInputs,
      h(
        'nc-select',
        {
          ...rest,
          ref: this.triggerRef,
          id: resolvedId,
          role: 'combobox',
          tabindex: isDisabled ? -1 : 0,
          'aria-haspopup': 'listbox',
          'aria-expanded': isOpen ? 'true' : 'false',
          'aria-controls': isOpen ? listboxId : undefined,
          'aria-activedescendant': isOpen && !(searchable && isSearchFocused) ? activeOptionId : undefined,
          'aria-labelledby':
            rest['aria-labelledby'] ?? (rest['aria-label'] ? undefined : field?.labelId),
          'aria-describedby': rest['aria-describedby'] ?? field?.describedById,
          'aria-disabled': isDisabled ? 'true' : undefined,
          'aria-required': rest['aria-required'] ?? (isRequired ? 'true' : undefined),
          'aria-invalid':
            rest['aria-invalid'] ?? (effectiveStatus === 'danger' || field?.invalid ? 'true' : undefined),
          class: cx(
            'nc-select',
            `nc-select-${size}`,
            isOpen && 'nc-select-open',
            isDisabled && 'nc-select-disabled',
            focused && 'nc-select-focused',
            effectiveStatus && effectiveStatus !== 'default' && `nc-select-${effectiveStatus}`,
          ),
          onClick: (/** @type {any} */ e) => {
            if (isDisabled) return;
            togglePanel();
            if (typeof onClick === 'function') onClick(e);
          },
          onFocus: (/** @type {any} */ e) => {
            this.focused.value = true;
            if (typeof onFocus === 'function') onFocus(e);
          },
          onBlur: (/** @type {any} */ e) => {
            this.focused.value = false;
            if (typeof onBlur === 'function') onBlur(e);
          },
        },
        h(
          'span',
          { class: cx('nc-select-value', !hasValue && 'nc-select-placeholder') },
          selectedOption?.iconClass
            ? h('span', { class: cx('nc-select-option-icon', selectedOption.iconClass) })
            : null,
          displayValue || placeholder,
        ),
        h(
          'span',
          {
            class: cx('nc-select-arrow', isOpen && 'nc-select-arrow-open'),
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
                'nc-select-panel',
                'nc-select-overlay-panel',
                overlayStyle && 'nc-overlay-fixed',
                searchable && 'nc-select-panel-searchable',
              ),
              style: overlayStyle || undefined,
              onClick: (/** @type {any} */ e) => e.stopPropagation(),
            },
            searchable
              ? h(
                  'div',
                  { class: 'nc-select-search-wrapper' },
                  h(
                    'svg',
                    {
                      class: 'nc-select-search-icon',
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
                    ref: this.searchRef,
                    type: 'text',
                    role: 'combobox',
                    class: 'nc-select-search-input',
                    placeholder: searchPlaceholder,
                    'aria-label': searchPlaceholder,
                    'aria-expanded': 'true',
                    'aria-autocomplete': 'list',
                    'aria-controls': listboxId,
                    'aria-activedescendant': activeOptionId,
                    value: searchQuery,
                    onFocus: () => {
                      this.searchFocused.value = true;
                    },
                    onBlur: () => {
                      this.searchFocused.value = false;
                    },
                    onInput: (/** @type {any} */ e) => {
                      const q = String(e?.target?.value ?? '');
                      this.searchQuery.value = q;
                      const nextVisible = q
                        ? allOptions.filter((o) => o.label.toLowerCase().includes(q.toLowerCase()))
                        : allOptions;
                      this.activeIndex.value = nextVisible.findIndex((o) => !o.disabled);
                      if (typeof onSearch === 'function') onSearch(q);
                    },
                    onClick: (/** @type {any} */ e) => e.stopPropagation(),
                  }),
                  isLoading ? h('div', { class: 'nc-select-loading-spinner', 'aria-hidden': 'true' }) : null,
                )
              : null,
            h(
              'div',
              {
                id: listboxId,
                class: 'nc-select-options',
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
                      'nc-select-option',
                      selected && 'nc-select-option-selected',
                      opt.disabled && 'nc-select-option-disabled',
                      idx === effectiveActiveIndex && 'nc-select-option-active',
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
                        'nc-checkbox',
                        { 'aria-hidden': 'true' },
                        h(
                          'span',
                          {
                            class: cx(
                              'nc-checkbox',
                              'nc-checkbox-sm',
                              selected && 'nc-checkbox-checked',
                              opt.disabled && 'nc-checkbox-disabled',
                            ),
                          },
                          h(
                            'span',
                            { class: 'nc-checkbox-box' },
                            selected
                              ? h(
                                  'svg',
                                  {
                                    class: 'nc-checkbox-icon',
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
                    ? h('span', { class: cx('nc-select-option-icon', opt.iconClass) })
                    : null,
                  h('span', { class: 'nc-select-option-label' }, opt.label),
                );
              }),
              isLoading && (!searchable || visibleOptions.length === 0)
                ? h(
                    'div',
                    {
                      class: 'nc-select-no-options nc-select-loading',
                      role: 'status',
                      'aria-live': 'polite',
                      style: { display: 'inline-flex', alignItems: 'center', justifyContent: 'center', gap: '0.5rem' },
                    },
                    h('span', { class: 'nc-select-loading-spinner', 'aria-hidden': 'true', style: { marginLeft: '0' } }),
                    'Loading\u2026',
                  )
                : null,
              !isLoading && visibleOptions.length === 0
                ? h(
                    'div',
                    { class: 'nc-select-no-options' },
                    searchQuery ? 'No matching options' : 'No options available',
                  )
                : null,
            ),
          )
        : null,
    );
  }
}
