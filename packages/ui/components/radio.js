// @ts-check
/**
 * `RcRadioGroup` & `RcRadioButton` (`<rc-radio-group>`, `<rc-radio-button>`).
 */

import { h, useEffect, useRef, createContext, useContext } from '../../core/index.js';
import {
  cx,
  unwrap,
  toChildren,
  valuesEqual,
  collectElements,
  FieldContext,
} from './shared.js';

const RadioGroupContext = createContext(/** @type {any} */ (null));

/**
 * 1:1 Resolve `<rc-radio-group>` supporting both declarative `<RcRadioButton>` children
 * and data-driven `options: Array<{ value, label, disabled? }>`.
 *
 * @param {{
 *   name?: string,
 *   value?: any,
 *   options?: Array<{ value: any, label: any, disabled?: boolean }>,
 *   disabled?: boolean,
 *   size?: 'sm' | 'md',
 *   onChange?: (value: any, event: any) => void,
 *   children?: any,
 *   class?: string,
 *   className?: string,
 *   [key: string]: any
 * }} [props]
 */
export function RcRadioGroup(props = {}) {
  const {
    name,
    value,
    options,
    disabled = false,
    size = 'md',
    onChange,
    children,
    class: cls,
    className,
    ...rest
  } = props;

  const field = useContext(FieldContext);
  const groupRef = useRef(/** @type {any} */ (null));
  const elValueMapRef = useRef(/** @type {WeakMap<object, any>} */ (new WeakMap()));
  const resolvedValue = unwrap(value);
  const resolvedOptions = unwrap(options);
  const isDisabled = Boolean(unwrap(disabled));

  const flatChildren = toChildren(children);

  /** @type {Array<{ value: any, disabled: boolean }>} */
  const allRadios = [];
  if (Array.isArray(resolvedOptions)) {
    for (const opt of resolvedOptions) {
      if (opt && typeof opt === 'object') {
        allRadios.push({ value: opt.value, disabled: isDisabled || Boolean(opt.disabled) });
      }
    }
  }
  for (const child of flatChildren) {
    if (child && typeof child === 'object' && child.type === RcRadioButton) {
      allRadios.push({
        value: child.props?.value,
        disabled: isDisabled || Boolean(unwrap(child.props?.disabled)),
      });
    }
  }

  const enabledRadios = allRadios.filter((r) => !r.disabled);
  const hasCheckedEnabled = enabledRadios.some((r) => valuesEqual(r.value, resolvedValue));
  const firstEnabledValue = enabledRadios.length > 0 ? enabledRadios[0].value : undefined;

  const ctxValue = {
    name,
    value: resolvedValue,
    disabled: isDisabled,
    size,
    hasCheckedEnabled,
    firstEnabledValue,
    /**
     * @param {any} el
     * @param {any} val
     */
    registerEl(el, val) {
      if (el && typeof el === 'object') {
        elValueMapRef.current.set(el, val);
      }
    },
    /**
     * @param {any} nextVal
     * @param {any} event
     */
    select(nextVal, event) {
      if (isDisabled) return;
      if (typeof onChange === 'function') {
        onChange(nextVal, event);
      }
    },
    /**
     * Move focus and selection to the next/previous enabled radio button (wrapping).
     * @param {any} currentEl
     * @param {1 | -1} delta
     * @param {any} event
     */
    moveFocus(currentEl, delta, event) {
      if (isDisabled || !groupRef.current) return;
      const enabledEls = collectElements(
        groupRef.current,
        (el) =>
          el.tagName === 'RC-RADIO-BUTTON' &&
          el.getAttribute('aria-disabled') !== 'true' &&
          !(el.className && String(el.className).includes('rc-radio-button-disabled')),
      );
      if (enabledEls.length === 0) return;
      const currentIdx = enabledEls.indexOf(currentEl);
      const startIdx = currentIdx >= 0 ? currentIdx : 0;
      const nextIdx = (startIdx + delta + enabledEls.length) % enabledEls.length;
      const nextEl = enabledEls[nextIdx];
      if (nextEl && typeof nextEl.focus === 'function') {
        nextEl.focus();
      }
      if (elValueMapRef.current.has(nextEl)) {
        const nextVal = elValueMapRef.current.get(nextEl);
        if (typeof onChange === 'function') {
          onChange(nextVal, event);
        }
      }
    },
  };

  const optionChildren = Array.isArray(resolvedOptions)
    ? resolvedOptions.map((opt, idx) =>
        h(
          RcRadioButton,
          {
            key: `${idx}-${String(opt.value)}`,
            value: opt.value,
            disabled: opt.disabled,
          },
          opt.label,
        ),
      )
    : [];

  return h(
    RadioGroupContext.Provider,
    { value: ctxValue },
    h(
      'rc-radio-group',
      {
        ...rest,
        ref: groupRef,
        role: 'radiogroup',
        'aria-labelledby':
          rest['aria-labelledby'] ?? (rest['aria-label'] ? undefined : field?.labelId),
        'aria-describedby': rest['aria-describedby'] ?? field?.describedById,
        'data-name': name,
        class: cx(
          'rc-radio-group',
          `rc-radio-group-${size}`,
          isDisabled && 'rc-radio-group-disabled',
          cls,
          className,
        ),
      },
      ...optionChildren,
      ...flatChildren,
    ),
  );
}

/**
 * 1:1 Resolve `<rc-radio-button>`.
 *
 * @param {{
 *   value?: any,
 *   checked?: boolean,
 *   disabled?: boolean,
 *   size?: 'sm' | 'md',
 *   label?: any,
 *   onChange?: (value: any, event: any) => void,
 *   children?: any,
 *   class?: string,
 *   className?: string,
 *   [key: string]: any
 * }} [props]
 */
export function RcRadioButton(props = {}) {
  const {
    value,
    checked,
    disabled = false,
    size,
    label,
    onChange,
    children,
    class: cls,
    className,
    ...rest
  } = props;

  const group = useContext(RadioGroupContext);
  const btnRef = useRef(/** @type {any} */ (null));
  const resolvedSize = size ?? group?.size ?? 'md';
  const isDisabled = Boolean(unwrap(disabled)) || Boolean(group?.disabled);
  const isChecked =
    checked !== undefined ? Boolean(unwrap(checked)) : group ? valuesEqual(group.value, value) : false;

  useEffect(() => {
    if (group && btnRef.current) {
      group.registerEl(btnRef.current, value);
    }
  });

  const isTabStop =
    !isDisabled &&
    (!group || isChecked || (!group.hasCheckedEnabled && valuesEqual(group.firstEnabledValue, value)));

  /** @param {any} event */
  function handleSelect(event) {
    if (isDisabled) return;
    if (group) {
      group.select(value, event);
    } else if (typeof onChange === 'function') {
      onChange(value, event);
    }
  }

  /** @param {any} event */
  function handleKeyDown(event) {
    if (isDisabled) return;
    if (event.key === ' ' || event.key === 'Spacebar' || event.key === 'Enter') {
      event.preventDefault();
      handleSelect(event);
      return;
    }
    if (group && (event.key === 'ArrowDown' || event.key === 'ArrowRight')) {
      event.preventDefault();
      group.moveFocus(btnRef.current || event.currentTarget, 1, event);
      return;
    }
    if (group && (event.key === 'ArrowUp' || event.key === 'ArrowLeft')) {
      event.preventDefault();
      group.moveFocus(btnRef.current || event.currentTarget, -1, event);
    }
  }

  const labelNodes = label !== undefined && label !== null && label !== false ? [label] : toChildren(children);

  return h(
    'rc-radio-button',
    {
      ...rest,
      ref: btnRef,
      role: 'radio',
      'aria-checked': isChecked ? 'true' : 'false',
      'aria-disabled': isDisabled ? 'true' : undefined,
      tabindex: isDisabled ? undefined : isTabStop ? 0 : -1,
      class: cx(
        'rc-radio-button',
        `rc-radio-button-${resolvedSize}`,
        isChecked && 'rc-radio-button-checked',
        isDisabled && 'rc-radio-button-disabled',
        cls,
        className,
      ),
      onClick: handleSelect,
      onKeyDown: handleKeyDown,
    },
    h('span', { class: 'rc-radio-button-control' }, h('span', { class: 'rc-radio-button-dot' })),
    h('span', { class: 'rc-radio-button-label' }, ...labelNodes),
  );
}
