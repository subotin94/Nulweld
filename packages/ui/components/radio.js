// @ts-check
/**
 * `RcRadioGroup` & `RcRadioButton` (`<rc-radio-group>`, `<rc-radio-button>`).
 */

import { h, Component, createContext, getContext } from '../../core/index.js';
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
export class RcRadioGroup extends Component {
  /** @type {{ current: any }} */
  groupRef = { current: null };
  /** @type {WeakMap<object, any>} */
  elValueMap = new WeakMap();

  render() {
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
    } = this.props || {};

    const field = getContext(FieldContext);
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
    /**
     * Recursively traverse child VNode subtrees to discover static `<RcRadioButton>` descriptors,
     * skipping nested `<RcRadioGroup>` boundaries.
     * @param {any} node
     */
    const collectRadioVNodes = (node) => {
      if (node === null || node === undefined || typeof node === 'boolean') return;
      if (Array.isArray(node)) {
        for (const item of node) collectRadioVNodes(item);
        return;
      }
      if (typeof node !== 'object') return;
      if (node.type === RcRadioGroup) return;
      if (node.type === RcRadioButton) {
        allRadios.push({
          value: node.props?.value,
          disabled: isDisabled || Boolean(unwrap(node.props?.disabled)),
        });
        return;
      }
      const nested =
        Array.isArray(node.children) && node.children.length > 0
          ? node.children
          : node.props?.children;
      if (nested !== undefined && nested !== null) {
        collectRadioVNodes(nested);
      }
    };
    collectRadioVNodes(flatChildren);

    const enabledRadios = allRadios.filter((r) => !r.disabled);
    const hasDiscoveredRadios = allRadios.length > 0;
    const hasCheckedEnabled = enabledRadios.some((r) => valuesEqual(r.value, resolvedValue));
    const firstEnabledValue = enabledRadios.length > 0 ? enabledRadios[0].value : undefined;

    const ctxValue = {
      name,
      value: resolvedValue,
      disabled: isDisabled,
      size,
      hasDiscoveredRadios,
      hasCheckedEnabled,
      firstEnabledValue,
      /**
       * @param {any} el
       * @param {any} val
       */
      registerEl: (el, val) => {
        if (el && typeof el === 'object') {
          this.elValueMap.set(el, val);
        }
      },
      /**
       * @param {any} nextVal
       * @param {any} event
       */
      select: (nextVal, event) => {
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
      moveFocus: (currentEl, delta, event) => {
        if (isDisabled || !this.groupRef.current) return;
        const enabledEls = collectElements(
          this.groupRef.current,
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
        if (this.elValueMap.has(nextEl)) {
          const nextVal = this.elValueMap.get(nextEl);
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
          ref: this.groupRef,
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
export class RcRadioButton extends Component {
  /** @type {{ current: any }} */
  btnRef = { current: null };
  /** @type {any} */
  _lastGroup = null;
  /** @type {any} */
  _lastValue = undefined;

  _registerEl() {
    if (this._lastGroup && this.btnRef.current) {
      this._lastGroup.registerEl(this.btnRef.current, this._lastValue);
    }
  }

  afterViewChecked() {
    this._registerEl();
  }

  render() {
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
    } = this.props || {};

    const group = getContext(RadioGroupContext);
    this._lastGroup = group;
    this._lastValue = value;

    const resolvedSize = size ?? group?.size ?? 'md';
    const isDisabled = Boolean(unwrap(disabled)) || Boolean(group?.disabled);
    const isChecked =
      checked !== undefined ? Boolean(unwrap(checked)) : group ? valuesEqual(group.value, value) : false;

    const isTabStop =
      !isDisabled &&
      (!group ||
        isChecked ||
        !group.hasDiscoveredRadios ||
        (!group.hasCheckedEnabled && valuesEqual(group.firstEnabledValue, value)));

    /** @param {any} event */
    const handleSelect = (event) => {
      if (isDisabled) return;
      if (group) {
        group.select(value, event);
      } else if (typeof onChange === 'function') {
        onChange(value, event);
      }
    };

    /** @param {any} event */
    const handleKeyDown = (event) => {
      if (isDisabled) return;
      if (event.key === ' ' || event.key === 'Spacebar' || event.key === 'Enter') {
        event.preventDefault();
        handleSelect(event);
        return;
      }
      if (group && (event.key === 'ArrowDown' || event.key === 'ArrowRight')) {
        event.preventDefault();
        group.moveFocus(this.btnRef.current || event.currentTarget, 1, event);
        return;
      }
      if (group && (event.key === 'ArrowUp' || event.key === 'ArrowLeft')) {
        event.preventDefault();
        group.moveFocus(this.btnRef.current || event.currentTarget, -1, event);
      }
    };

    const labelNodes = label !== undefined && label !== null && label !== false ? [label] : toChildren(children);

    return h(
      'rc-radio-button',
      {
        ...rest,
        ref: this.btnRef,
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
}
