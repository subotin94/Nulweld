// @ts-check
/**
 * @nulweld/ui — RcAutocomplete (`<rc-autocomplete>`).
 * 1:1 Resolve Components searchable combobox with async loading, debounce,
 * clear button, keyboard navigation, FieldContext integration, and fixed overlay escape.
 * Zero external dependencies; browser-safe.
 */

import { h, useContext, useState, useEffect, useRef } from '../../core/index.js';
import {
  cx,
  unwrap,
  isSignalLike,
  valuesEqual,
  useUiId,
  computeFixedOverlayStyle,
  FieldContext,
} from './shared.js';
import { RcIcon } from './icon.js';
import { RcSpinner } from './spinner.js';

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
        description: item.description,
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
 * 1:1 Resolve `<rc-autocomplete>` combobox input with dropdown suggestions.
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
export function RcAutocomplete(props = {}) {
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
    required = false,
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
  } = props;

  const field = useContext(FieldContext);
  const hostRef = useRef(/** @type {any} */ (null));
  const inputRef = useRef(/** @type {any} */ (null));
  const debounceRef = useRef(/** @type {any} */ (null));
  const typingRef = useRef(false);
  const uid = useUiId('rc-ac');
  const listboxId = `${uid}-listbox`;

  const resolvedOptions = normalizeOptions(unwrap(options));
  const isDisabled = Boolean(unwrap(disabled));
  const isLoading = Boolean(unwrap(loading));
  const isSignalValue = isSignalLike(value);
  const isControlled =
    value !== undefined &&
    (isSignalValue || typeof onInput === 'function' || typeof onChange === 'function');

  const initialText = (() => {
    const raw = value !== undefined ? unwrap(value) : defaultValue;
    if (raw === null || raw === undefined) return '';
    const str = String(raw);
    const matched = resolvedOptions.find((o) => valuesEqual(o.value, str));
    return matched ? matched.label : str;
  })();

  const [internalText, setInternalText] = useState(initialText);
  const [selectedValue, setSelectedValue] = useState(
    /** @type {string | number | undefined} */ (value !== undefined ? unwrap(value) : undefined),
  );
  const [open, setOpen] = useState(false);
  const [focused, setFocused] = useState(false);
  const [activeIndex, setActiveIndex] = useState(-1);
  const [overlayStyle, setOverlayStyle] = useState(
    /** @type {Record<string, string | number> | null} */ (null),
  );

  const rawExternalValue = isControlled ? unwrap(value) : undefined;
  const externalStr =
    rawExternalValue === null || rawExternalValue === undefined ? '' : String(rawExternalValue);
  const lastExternalRef = useRef(externalStr);
  if (lastExternalRef.current !== externalStr) {
    lastExternalRef.current = externalStr;
    typingRef.current = false;
  }
  const matchedExternalOpt = isControlled && !typingRef.current
    ? resolvedOptions.find((o) => valuesEqual(o.value, externalStr))
    : null;
  const usesSignalDraft = isControlled && isSignalValue && typeof onInput !== 'function' && typeof onChange !== 'function' && typingRef.current;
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

  // Filter options locally unless filterFn === null (async server-filtered mode)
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

  // Derive always-valid active option index synchronously (never points to a disabled option)
  const firstEnabled = firstEnabledIndex(visibleOptions);
  const effectiveActiveIndex =
    activeIndex >= 0 && activeIndex < visibleOptions.length && !visibleOptions[activeIndex]?.disabled
      ? activeIndex
      : firstEnabled;

  // Clean up debounce timer on unmount
  useEffect(() => {
    return () => {
      if (debounceRef.current !== null) {
        clearTimeout(debounceRef.current);
        debounceRef.current = null;
      }
    };
  }, []);

  // Close when disabled becomes true
  useEffect(() => {
    if ((isDisabled || readonly) && open) {
      setOpen(false);
    }
  }, [isDisabled, readonly, open]);

  // Viewport-anchored fixed positioning so dropdown escapes overflow:hidden cards/dialogs
  useEffect(() => {
    if (!isOpen) {
      setOverlayStyle(null);
      return;
    }
    const updatePos = () => {
      setOverlayStyle(computeFixedOverlayStyle(inputRef.current || hostRef.current, { matchWidth: true }));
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

  // Outside click closes popup
  useEffect(() => {
    if (!isOpen || typeof document === 'undefined' || typeof document.addEventListener !== 'function') {
      return;
    }
    /** @param {any} e */
    function onDocMouseDown(e) {
      const host = hostRef.current;
      if (host && typeof host.contains === 'function' && !host.contains(e.target)) {
        typingRef.current = false;
        setOpen(false);
        setFocused(false);
      }
    }
    document.addEventListener('mousedown', onDocMouseDown);
    return () => {
      if (typeof document.removeEventListener === 'function') {
        document.removeEventListener('mousedown', onDocMouseDown);
      }
    };
  }, [isOpen]);

  /** @param {string} q */
  function scheduleSearch(q) {
    if (typeof onSearch !== 'function') return;
    if (debounceRef.current !== null) {
      clearTimeout(debounceRef.current);
      debounceRef.current = null;
    }
    const ms = Math.max(0, Number(debounceMs) || 0);
    if (ms > 0) {
      debounceRef.current = setTimeout(() => {
        debounceRef.current = null;
        onSearch(q);
      }, ms);
    } else {
      onSearch(q);
    }
  }

  /** @param {number} dir */
  function moveActive(dir) {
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
        setActiveIndex(idx);
        return;
      }
    }
  }

  /** @param {{ value: string | number, label: string, disabled: boolean, icon?: string, description?: string }} opt */
  function selectOption(opt) {
    if (!opt || opt.disabled || isDisabled) return;
    typingRef.current = false;
    if (!isControlled) {
      setInternalText(opt.label);
    }
    setSelectedValue(opt.value);
    setOpen(false);
    if (typeof onSelect === 'function') onSelect(opt);
    if (typeof onChange === 'function') onChange(String(opt.value), opt);
  }

  /** @param {any} e */
  function handleInput(e) {
    if (isDisabled || readonly) return;
    const next = String(e?.target?.value ?? '');
    typingRef.current = true;
    if (!isControlled || (isSignalValue && typeof onInput !== 'function' && typeof onChange !== 'function')) {
      setInternalText(next);
    }
    setSelectedValue(undefined);
    if (next.length >= minLen) {
      setOpen(true);
      setActiveIndex(-1);
    } else {
      setOpen(false);
    }
    if (typeof onInput === 'function') onInput(next, e);
    if (typeof onChange === 'function') onChange(next, undefined);
    scheduleSearch(next);
  }

  /** @param {any} e */
  function handleClear(e) {
    if (e && typeof e.stopPropagation === 'function') e.stopPropagation();
    if (isDisabled || readonly) return;
    typingRef.current = false;
    if (debounceRef.current !== null) {
      clearTimeout(debounceRef.current);
      debounceRef.current = null;
    }
    if (!isControlled) {
      setInternalText('');
    }
    setSelectedValue(undefined);
    setActiveIndex(-1);
    setOpen(false);
    if (typeof onClear === 'function') onClear();
    if (typeof onInput === 'function') onInput('', e);
    if (typeof onChange === 'function') onChange('', undefined);
    if (typeof onSearch === 'function') onSearch('');
    if (inputRef.current && typeof inputRef.current.focus === 'function') {
      inputRef.current.focus();
    }
  }

  /** @param {any} e */
  function handleKeyDown(e) {
    if (isDisabled || readonly) return;
    const key = e.key;
    if (key === 'ArrowDown') {
      e.preventDefault();
      if (!isOpen) {
        if (currentText.length >= minLen) {
          setOpen(true);
          setActiveIndex(firstEnabledIndex(visibleOptions));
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
          setOpen(true);
          let last = -1;
          for (let i = visibleOptions.length - 1; i >= 0; i--) {
            if (!visibleOptions[i].disabled) {
              last = i;
              break;
            }
          }
          setActiveIndex(last);
        }
      } else {
        moveActive(-1);
      }
      return;
    }
    if (key === 'Home' && isOpen) {
      e.preventDefault();
      setActiveIndex(firstEnabledIndex(visibleOptions));
      return;
    }
    if (key === 'End' && isOpen) {
      e.preventDefault();
      for (let i = visibleOptions.length - 1; i >= 0; i--) {
        if (!visibleOptions[i].disabled) {
          setActiveIndex(i);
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
      if (isOpen) {
        e.preventDefault();
        setOpen(false);
      }
      return;
    }
    if (key === 'Tab') {
      if (isOpen) {
        setOpen(false);
      }
    }
  }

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
    'rc-autocomplete',
    {
      ...hostRest,
      ref: hostRef,
      class: cx(
        'rc-autocomplete',
        hasValue && clearable && 'rc-autocomplete-has-value',
        isOpen && 'rc-autocomplete-open',
        isLoading && 'rc-autocomplete-loading',
        cls,
        className,
      ),
    },
    isLoading
      ? h(
          'span',
          { class: 'rc-autocomplete-inline-spinner', 'aria-hidden': 'true' },
          h(RcSpinner, { size: 'sm', status: 'primary' }),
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
      ref: inputRef,
      id: inputId,
      name,
      rcInput: '',
      type: 'text',
      role: 'combobox',
      'aria-autocomplete': 'list',
      'aria-haspopup': 'listbox',
      'aria-expanded': isOpen ? 'true' : 'false',
      'aria-controls': isOpen ? listboxId : undefined,
      'aria-activedescendant': activeOptionId,
      autocomplete: inputRest.autocomplete ?? inputRest.autoComplete ?? 'off',
      class: cx(
        'rc-input',
        `rc-input-${size}`,
        effectiveStatus !== 'default' && `rc-input-${effectiveStatus}`,
        focused && 'rc-input-focused',
      ),
      value: currentText,
      placeholder,
      disabled: isDisabled,
      readOnly: readonly,
      required,
      onInput: handleInput,
      onKeyDown: handleKeyDown,
      onFocus: (/** @type {any} */ e) => {
        setFocused(true);
        if (openOnFocus && !isDisabled && !readonly && currentText.length >= minLen) {
          setOpen(true);
          setActiveIndex(firstEnabledIndex(visibleOptions));
        }
        if (typeof onFocus === 'function') onFocus(e);
      },
      onBlur: (/** @type {any} */ e) => {
        setFocused(false);
        typingRef.current = false;
        if (typeof onBlur === 'function') onBlur(e);
      },
    }),
    clearable && hasValue && !isDisabled && !readonly
      ? h(
          'button',
          {
            type: 'button',
            class: 'rc-autocomplete-clear',
            'aria-label': clearAriaLabel,
            onMouseDown: (/** @type {any} */ e) => {
              if (e && typeof e.preventDefault === 'function') e.preventDefault();
            },
            onClick: handleClear,
          },
          h(RcIcon, { name: 'close', size: '14px' }),
        )
      : null,
    isOpen
      ? h(
          'div',
          {
            id: listboxId,
            role: 'listbox',
            class: cx(
              'rc-select-panel',
              'rc-autocomplete-panel',
              'rc-select-overlay-panel',
              overlayStyle && 'rc-overlay-fixed',
            ),
            style: overlayStyle || undefined,
          },
          isLoading
            ? h(
                'div',
                { class: 'rc-autocomplete-loading-indicator', role: 'status' },
                h(RcSpinner, { size: 'sm', status: 'primary' }),
                h('span', { class: 'rc-autocomplete-loading-text' }, loadingText),
              )
            : visibleOptions.length === 0
              ? h('div', { class: 'rc-select-no-options' }, emptyText)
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
                        'rc-select-option',
                        isActive && 'rc-select-option-active',
                        isSelected && 'rc-select-option-selected',
                        opt.disabled && 'rc-select-option-disabled',
                      ),
                      onMouseEnter: () => {
                        if (!opt.disabled) setActiveIndex(idx);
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
                                { class: 'rc-select-option-icon', 'aria-hidden': 'true' },
                                h(RcIcon, { name: opt.icon, size: '16px' }),
                              )
                            : null,
                          h('span', { class: 'rc-select-option-label' }, opt.label),
                        ],
                  );
                }),
        )
      : null,
  );
}
