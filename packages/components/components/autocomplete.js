// @ts-check
/**
 * @nulweld/components — NcAutocomplete (`<nc-autocomplete>`).
 * Nulweld Components searchable combobox with async loading, debounce,
 * clear button, keyboard navigation, FieldContext integration, and fixed overlay escape.
 * Zero external dependencies; browser-safe.
 */

import { h, Component, signal, computed, effect, batch, getContext } from '../../core/index.js';
import {
  cx,
  unwrap,
  isSignalLike,
  valuesEqual,
  createUiId,
  computeFixedOverlayStyle,
  FieldContext,
  scrollActiveOptionIntoView,
} from './shared.js';
import { NcIcon } from './icon.js';
import { NcSpinner } from './spinner.js';

/**
 * Normalize string or object options into a consistent option shape.
 * @param {any} raw
 * @returns {Array<{ value: string | number, label: string, disabled: boolean, icon?: string, description?: string }>}
 */
function normalizeOptions(raw) {
  if (!Array.isArray(raw)) return [];
  /** @type {Array<{ value: string | number, label: string, disabled: boolean, icon?: string, description?: string }>} */
  const out = [];
  for (const item of raw) {
    if (typeof item === 'string' || typeof item === 'number') {
      const s = String(item);
      out.push({ value: item, label: s, disabled: false });
    } else if (item && typeof item === 'object') {
      out.push({
        value: item.value !== undefined ? item.value : String(item.label ?? ''),
        label: item.label !== undefined ? String(item.label) : String(item.value ?? ''),
        disabled: Boolean(item.disabled),
        icon: item.icon,
        description: item.description != null ? String(item.description) : undefined,
      });
    }
  }
  return out;
}

/**
 * Find first enabled index in an options array.
 * @param {Array<{ disabled: boolean }>} opts
 * @returns {number}
 */
function firstEnabledIndex(opts) {
  return opts.findIndex((o) => !o.disabled);
}

/**
 * Nulweld `<nc-autocomplete>` combobox input with dropdown suggestions.
 *
 * @param {{
 *   id?: string,
 *   name?: string,
 *   value?: string | { value: string, peek: () => string },
 *   defaultValue?: string,
 *   options?: ReadonlyArray<string | { value: string | number, label: string, disabled?: boolean, icon?: string, description?: string }> | { value: any, peek: () => any },
 *   placeholder?: string,
 *   size?: 'sm' | 'md' | 'lg',
 *   status?: 'default' | 'success' | 'warning' | 'danger',
 *   disabled?: boolean | { value: boolean, peek: () => boolean },
 *   readonly?: boolean,
 *   required?: boolean,
 *   loading?: boolean | { value: boolean, peek: () => boolean },
 *   loadingText?: string,
 *   emptyText?: any,
 *   clearable?: boolean,
 *   clearAriaLabel?: string,
 *   openOnFocus?: boolean,
 *   minChars?: number,
 *   debounceMs?: number,
 *   filterFn?: ((option: { value: string | number, label: string, disabled?: boolean, icon?: string, description?: string }, query: string) => boolean) | null,
 *   renderOption?: (option: { value: string | number, label: string, disabled?: boolean, icon?: string, description?: string }, ctx: { active: boolean, selected: boolean }) => any,
 *   onInput?: (query: string, event: any) => void,
 *   onChange?: (value: string, option?: any) => void,
 *   onSelect?: (option: any) => void,
 *   onSearch?: (query: string) => void,
 *   onClear?: () => void,
 *   class?: string,
 *   className?: string,
 *   [key: string]: any
 * }} [props]
 */
export class NcAutocomplete extends Component {
  /** @type {{ current: any }} */
  hostRef = { current: null };
  /** @type {{ current: any }} */
  inputRef = { current: null };
  /** @type {any} */
  debounceTimer = null;
  typing = false;
  lastExternal = '';
  /** @type {string | null} */
  lastEmittedInput = null;
  uid = createUiId('nc-ac');

  _clearDebounceTimer() {
    if (this.debounceTimer !== null) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
  }

  internalText = signal('');
  selectedValue = signal(/** @type {string | number | undefined} */ (undefined));
  open = signal(false);
  focused = signal(false);
  activeIndex = signal(-1);
  overlayStyle = signal(/** @type {Record<string, string | number> | null} */ (null));
  isLockedSignal = computed(() => {
    const props = this.props || {};
    return Boolean(unwrap(props.disabled ?? false)) || Boolean(props.readonly ?? false);
  });
  isOpenSignal = computed(() => this._computeIsOpen());

  onInit() {
    const props = this.props || {};
    const resolvedOptions = normalizeOptions(unwrap(props.options ?? []));
    const raw = props.value !== undefined ? unwrap(props.value) : (props.defaultValue ?? '');
    const str = raw === null || raw === undefined ? '' : String(raw);
    const matched = resolvedOptions.find((o) => valuesEqual(o.value, str));
    this.internalText.value = matched ? matched.label : str;
    this.selectedValue.value = props.value !== undefined ? unwrap(props.value) : undefined;
    const isSignalValue = isSignalLike(props.value);
    const isControlled =
      props.value !== undefined &&
      (isSignalValue || typeof props.onInput === 'function' || typeof props.onChange === 'function');
    const rawExt = isControlled ? unwrap(props.value) : undefined;
    this.lastExternal = rawExt === null || rawExt === undefined ? '' : String(rawExt);
  }

  /** @param {Record<string, { previousValue: unknown, currentValue: unknown }>} changes */
  onChanges(changes) {
    if (
      changes?.value &&
      changes.value.currentValue !== undefined &&
      !isSignalLike(changes.value.currentValue)
    ) {
      const props = this.props || {};
      const isControlled =
        typeof props.onInput === 'function' || typeof props.onChange === 'function';
      if (isControlled) return;
      const resolvedOptions = normalizeOptions(unwrap(props.options ?? []));
      const raw = changes.value.currentValue;
      const str = raw === null ? '' : String(raw);
      const matched = resolvedOptions.find((o) => valuesEqual(o.value, str));
      this.typing = false;
      this.lastEmittedInput = null;
      batch(() => {
        this.internalText.value = matched ? matched.label : str;
        this.selectedValue.value = /** @type {string | number | undefined} */ (raw);
      });
    }
  }

  _computeIsOpen() {
    const props = this.props || {};
    const isDisabled = Boolean(unwrap(props.disabled ?? false));
    const readonly = Boolean(props.readonly ?? false);
    const minLen = Math.max(0, Number(props.minChars ?? 0) || 0);
    const resolvedOptions = normalizeOptions(unwrap(props.options ?? []));
    const isSignalValue = isSignalLike(props.value);
    const isControlled =
      props.value !== undefined &&
      (isSignalValue || typeof props.onInput === 'function' || typeof props.onChange === 'function');
    const rawExt = isControlled ? unwrap(props.value) : undefined;
    const externalStr = rawExt === null || rawExt === undefined ? '' : String(rawExt);
    const isTyping =
      this.typing && (this.lastExternal === externalStr || this.lastEmittedInput === externalStr);
    const matchedExternalOpt = isControlled && !isTyping
      ? resolvedOptions.find((o) => valuesEqual(o.value, externalStr))
      : null;
    const usesSignalDraft =
      isControlled && isSignalValue && typeof props.onInput !== 'function' && typeof props.onChange !== 'function' && isTyping;
    const currentText = usesSignalDraft
      ? this.internalText.value
      : isControlled
        ? matchedExternalOpt
          ? matchedExternalOpt.label
          : externalStr
        : this.internalText.value;
    return this.open.value && !isDisabled && !readonly && currentText.length >= minLen;
  }

  afterViewChecked() {
    if (this._scrollActiveOnCommit) {
      this._scrollActiveOnCommit = false;
      if (this.open.peek()) scrollActiveOptionIntoView(this.hostRef.current);
    }
  }

  afterViewInit() {
    const disposeDisabled = effect(() => {
      if (this.isLockedSignal.value && this.open.value) {
        this.open.value = false;
      }
    });

    const disposePos = effect(() => {
      if (!this.isOpenSignal.value) {
        this.overlayStyle.value = null;
        return;
      }
      const updatePos = () => {
        this.overlayStyle.value = computeFixedOverlayStyle(this.inputRef.current || this.hostRef.current, { matchWidth: true });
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

    const disposeOutside = effect(() => {
      if (!this.isOpenSignal.value || typeof document === 'undefined' || typeof document.addEventListener !== 'function') {
        return;
      }
      /** @param {any} e */
      const onDocMouseDown = (e) => {
        const host = this.hostRef.current;
        if (host && typeof host.contains === 'function' && !host.contains(e.target)) {
          this.typing = false;
          this.lastEmittedInput = null;
          this._clearDebounceTimer();
          batch(() => {
            this.open.value = false;
            this.focused.value = false;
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

    return () => {
      disposeOutside();
      disposePos();
      disposeDisabled();
      this._clearDebounceTimer();
    };
  }

  render() {
    const {
      id,
      name,
      value,
      defaultValue = '',
      options = [],
      placeholder = '',
      size = 'md',
      status = 'default',
      disabled = false,
      readonly = false,
      required,
      loading = false,
      loadingText = 'Loading...',
      emptyText = 'No results found',
      clearable = true,
      clearAriaLabel = 'Clear value',
      openOnFocus = true,
      minChars = 0,
      debounceMs = 0,
      filterFn,
      renderOption,
      onInput,
      onChange,
      onSelect,
      onSearch,
      onClear,
      onFocus,
      onBlur,
      class: cls,
      className,
      ...rest
    } = this.props || {};

    const field = getContext(FieldContext);
    const uid = this.uid;
    const listboxId = `${uid}-listbox`;

    const resolvedOptions = normalizeOptions(unwrap(options));
    const isDisabled = Boolean(unwrap(disabled));
    const isRequired = required !== undefined ? Boolean(unwrap(required)) : Boolean(field?.required);
    const isLoading = Boolean(unwrap(loading));
    const isSignalValue = isSignalLike(value);
    const isControlled =
      value !== undefined &&
      (isSignalValue || typeof onInput === 'function' || typeof onChange === 'function');

    const internalText = this.internalText.value;
    const selectedValue = this.selectedValue.value;
    const open = this.open.value;
    const focused = this.focused.value;
    const activeIndex = this.activeIndex.value;
    const overlayStyle = this.overlayStyle.value;

    const rawExternalValue = isControlled ? unwrap(value) : undefined;
    const externalStr =
      rawExternalValue === null || rawExternalValue === undefined ? '' : String(rawExternalValue);
    if (this.lastExternal !== externalStr) {
      this.lastExternal = externalStr;
      if (this.typing && this.lastEmittedInput === externalStr) {
        this.lastEmittedInput = null;
      } else {
        this.typing = false;
        this.lastEmittedInput = null;
      }
    }
    const matchedExternalOpt = isControlled && !this.typing
      ? resolvedOptions.find((o) => valuesEqual(o.value, externalStr))
      : null;
    const usesSignalDraft = isControlled && isSignalValue && typeof onInput !== 'function' && typeof onChange !== 'function' && this.typing;
    const currentText = usesSignalDraft
      ? internalText
      : isControlled
        ? matchedExternalOpt
          ? matchedExternalOpt.label
          : externalStr
        : internalText;

    const effectiveSelectedValue = isControlled ? rawExternalValue : selectedValue;
    const hasValue = currentText.length > 0;
    const minLen = Math.max(0, Number(minChars) || 0);
    const isOpen = open && !isDisabled && !readonly && currentText.length >= minLen;

    const visibleOptions = (() => {
      if (filterFn === null) return resolvedOptions;
      const q = currentText.trim();
      if (!q) return resolvedOptions;
      if (typeof filterFn === 'function') {
        return resolvedOptions.filter((opt) => filterFn(opt, currentText));
      }
      const lower = q.toLowerCase();
      return resolvedOptions.filter(
        (opt) =>
          opt.label.toLowerCase().includes(lower) ||
          (opt.description && opt.description.toLowerCase().includes(lower)),
      );
    })();

    const firstEnabled = firstEnabledIndex(visibleOptions);
    const effectiveActiveIndex =
      activeIndex >= 0 && activeIndex < visibleOptions.length && !visibleOptions[activeIndex]?.disabled
        ? activeIndex
        : firstEnabled;

    /** @param {string} q */
    const scheduleSearch = (q) => {
      if (typeof onSearch !== 'function') return;
      this._clearDebounceTimer();
      const ms = Math.max(0, Number(debounceMs) || 0);
      if (ms > 0) {
        this.debounceTimer = setTimeout(() => {
          this.debounceTimer = null;
          onSearch(q);
        }, ms);
      } else {
        onSearch(q);
      }
    };

    /** @param {number} dir */
    const moveActive = (dir) => {
      const n = visibleOptions.length;
      if (n === 0) return;
      let idx = effectiveActiveIndex;
      for (let step = 0; step < n; step++) {
        if (idx < 0 || idx >= n) {
          idx = dir > 0 ? 0 : n - 1;
        } else {
          idx = (idx + dir + n) % n;
        }
        if (!visibleOptions[idx].disabled) {
          this.activeIndex.value = idx;
          return;
        }
      }
    };

    /** @param {{ value: string | number, label: string, disabled: boolean, icon?: string, description?: string }} opt */
    const selectOption = (opt) => {
      if (!opt || opt.disabled || isDisabled) return;
      this.typing = false;
      this.lastEmittedInput = null;
      this._clearDebounceTimer();
      batch(() => {
        if (!isControlled) {
          this.internalText.value = opt.label;
        }
        this.selectedValue.value = opt.value;
        this.open.value = false;
      });
      if (typeof onSelect === 'function') onSelect(opt);
      if (typeof onChange === 'function') onChange(String(opt.value), opt);
    };

    /** @param {any} e */
    const handleInput = (e) => {
      if (isDisabled || readonly) return;
      const next = String(e?.target?.value ?? '');
      this.typing = true;
      this.lastEmittedInput = next;
      batch(() => {
        if (!isControlled || (isSignalValue && typeof onInput !== 'function' && typeof onChange !== 'function')) {
          this.internalText.value = next;
        }
        this.selectedValue.value = undefined;
        if (next.length >= minLen) {
          this.open.value = true;
          this.activeIndex.value = -1;
        } else {
          this.open.value = false;
        }
      });
      if (typeof onInput === 'function') onInput(next, e);
      if (typeof onChange === 'function') onChange(next, undefined);
      scheduleSearch(next);
    };

    /** @param {any} e */
    const handleClear = (e) => {
      if (e && typeof e.stopPropagation === 'function') e.stopPropagation();
      if (isDisabled || readonly) return;
      this.typing = false;
      this.lastEmittedInput = null;
      this._clearDebounceTimer();
      batch(() => {
        if (!isControlled) {
          this.internalText.value = '';
        }
        this.selectedValue.value = undefined;
        this.activeIndex.value = -1;
        this.open.value = false;
      });
      if (typeof onClear === 'function') onClear();
      if (typeof onInput === 'function') onInput('', e);
      if (typeof onChange === 'function') onChange('', undefined);
      if (typeof onSearch === 'function') onSearch('');
      if (this.inputRef.current && typeof this.inputRef.current.focus === 'function') {
        this.inputRef.current.focus();
      }
    };

    /** @param {any} e */
    const handleKeyDown = (e) => {
      if (isDisabled || readonly) return;
      const key = e.key;
      if (key === 'ArrowDown' || key === 'ArrowUp' || key === 'Home' || key === 'End') {
        // Keyboard navigation only: hovering must never scroll the list under the pointer.
        this._scrollActiveOnCommit = true;
      }
      if (key === 'ArrowDown') {
        e.preventDefault();
        if (!isOpen) {
          if (currentText.length >= minLen) {
            this.open.value = true;
            this.activeIndex.value = firstEnabledIndex(visibleOptions);
          }
        } else {
          moveActive(1);
        }
        return;
      }
      if (key === 'ArrowUp') {
        e.preventDefault();
        if (!isOpen) {
          if (currentText.length >= minLen) {
            this.open.value = true;
            let last = -1;
            for (let i = visibleOptions.length - 1; i >= 0; i--) {
              if (!visibleOptions[i].disabled) {
                last = i;
                break;
              }
            }
            this.activeIndex.value = last;
          }
        } else {
          moveActive(-1);
        }
        return;
      }
      if (key === 'Home' && isOpen) {
        e.preventDefault();
        this.activeIndex.value = firstEnabledIndex(visibleOptions);
        return;
      }
      if (key === 'End' && isOpen) {
        e.preventDefault();
        for (let i = visibleOptions.length - 1; i >= 0; i--) {
          if (!visibleOptions[i].disabled) {
            this.activeIndex.value = i;
            break;
          }
        }
        return;
      }
      if (key === 'Enter' && isOpen && !isLoading) {
        const opt = effectiveActiveIndex >= 0 ? visibleOptions[effectiveActiveIndex] : null;
        if (opt && !opt.disabled) {
          e.preventDefault();
          selectOption(opt);
        }
        return;
      }
      if (key === 'Escape') {
        this._clearDebounceTimer();
        if (isOpen) {
          e.preventDefault();
          if (typeof e.stopPropagation === 'function') e.stopPropagation();
          this.open.value = false;
        }
        return;
      }
      if (key === 'Tab') {
        if (isOpen) {
          this.open.value = false;
        }
      }
    };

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

    const inputId = id ?? field?.forId;
    const activeOptionId =
      isOpen &&
      !isLoading &&
      effectiveActiveIndex >= 0 &&
      visibleOptions[effectiveActiveIndex] &&
      !visibleOptions[effectiveActiveIndex].disabled
        ? `${uid}-opt-${effectiveActiveIndex}`
        : undefined;

    /** @type {Record<string, any>} */
    const hostRest = {};
    /** @type {Record<string, any>} */
    const inputRest = {};
    for (const [k, v] of Object.entries(rest)) {
      if (k.startsWith('aria-') || k === 'autocomplete' || k === 'autoComplete' || k === 'autofocus' || k === 'autoFocus') {
        inputRest[k] = v;
      } else {
        hostRest[k] = v;
      }
    }

    return h(
      'nc-autocomplete',
      {
        ...hostRest,
        ref: this.hostRef,
        class: cx(
          'nc-autocomplete',
          hasValue && clearable && 'nc-autocomplete-has-value',
          isOpen && 'nc-autocomplete-open',
          isLoading && 'nc-autocomplete-loading',
          cls,
          className,
        ),
      },
      isLoading
        ? h(
            'span',
            { class: 'nc-autocomplete-inline-spinner', 'aria-hidden': 'true' },
            h(NcSpinner, { size: 'sm', status: 'primary' }),
          )
        : null,
      h('input', {
        'aria-labelledby':
          !inputRest['aria-label'] && !inputRest['aria-labelledby'] && !inputId
            ? field?.labelId
            : undefined,
        'aria-describedby': field?.describedById,
        'aria-invalid': effectiveStatus === 'danger' ? 'true' : undefined,
        ...inputRest,
        ref: this.inputRef,
        id: inputId,
        name,
        ncInput: '',
        type: 'text',
        role: 'combobox',
        'aria-autocomplete': 'list',
        'aria-haspopup': 'listbox',
        'aria-expanded': isOpen ? 'true' : 'false',
        'aria-controls': isOpen ? listboxId : undefined,
        'aria-activedescendant': activeOptionId,
        autocomplete: inputRest.autocomplete ?? inputRest.autoComplete ?? 'off',
        class: cx(
          'nc-input',
          `nc-input-${size}`,
          effectiveStatus !== 'default' && `nc-input-${effectiveStatus}`,
          focused && 'nc-input-focused',
        ),
        value: currentText,
        placeholder,
        disabled: isDisabled,
        readOnly: readonly,
        required: isRequired || undefined,
        onInput: handleInput,
        onKeyDown: handleKeyDown,
        onFocus: (/** @type {any} */ e) => {
          batch(() => {
            this.focused.value = true;
            if (openOnFocus && !isDisabled && !readonly && currentText.length >= minLen) {
              this.open.value = true;
              this.activeIndex.value = firstEnabledIndex(visibleOptions);
            }
          });
          if (typeof onFocus === 'function') onFocus(e);
        },
        onBlur: (/** @type {any} */ e) => {
          this.focused.value = false;
          this.typing = false;
          this.lastEmittedInput = null;
          if (typeof onBlur === 'function') onBlur(e);
        },
      }),
      clearable && hasValue && !isDisabled && !readonly
        ? h(
            'button',
            {
              type: 'button',
              class: 'nc-autocomplete-clear',
              'aria-label': clearAriaLabel,
              onMouseDown: (/** @type {any} */ e) => {
                if (e && typeof e.preventDefault === 'function') e.preventDefault();
              },
              onClick: handleClear,
            },
            h(NcIcon, { name: 'close', size: '14px' }),
          )
        : null,
      isOpen
        ? h(
            'div',
            {
              id: listboxId,
              role: 'listbox',
              class: cx(
                'nc-select-panel',
                'nc-autocomplete-panel',
                'nc-select-overlay-panel',
                overlayStyle && 'nc-overlay-fixed',
              ),
              style: overlayStyle || undefined,
            },
            isLoading
              ? h(
                  'div',
                  { class: 'nc-autocomplete-loading-indicator', role: 'status' },
                  h(NcSpinner, { size: 'sm', status: 'primary' }),
                  h('span', { class: 'nc-autocomplete-loading-text' }, loadingText),
                )
              : visibleOptions.length === 0
                ? h('div', { class: 'nc-select-no-options' }, emptyText)
                : visibleOptions.map((opt, idx) => {
                    const isActive = idx === effectiveActiveIndex && !opt.disabled;
                    const isSelected =
                      effectiveSelectedValue !== undefined &&
                      (valuesEqual(effectiveSelectedValue, opt.value) ||
                        valuesEqual(effectiveSelectedValue, opt.label));
                    return h(
                      'div',
                      {
                        key: `${String(opt.value)}-${idx}`,
                        id: `${uid}-opt-${idx}`,
                        role: 'option',
                        'aria-selected': isSelected ? 'true' : 'false',
                        'aria-disabled': opt.disabled ? 'true' : undefined,
                        class: cx(
                          'nc-select-option',
                          isActive && 'nc-select-option-active',
                          isSelected && 'nc-select-option-selected',
                          opt.disabled && 'nc-select-option-disabled',
                        ),
                        onMouseEnter: () => {
                          if (!opt.disabled) this.activeIndex.value = idx;
                        },
                        onMouseDown: (/** @type {any} */ e) => {
                          if (e && typeof e.preventDefault === 'function') e.preventDefault();
                        },
                        onClick: () => selectOption(opt),
                      },
                      typeof renderOption === 'function'
                        ? renderOption(opt, { active: isActive, selected: isSelected })
                        : [
                            opt.icon
                              ? h(
                                  'span',
                                  { class: 'nc-select-option-icon', 'aria-hidden': 'true' },
                                  h(NcIcon, { name: opt.icon, size: '16px' }),
                                )
                              : null,
                            h('span', { class: 'nc-select-option-label' }, opt.label),
                          ],
                    );
                  }),
          )
        : null,
    );
  }
}
