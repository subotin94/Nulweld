// @ts-check
/**
 * `<nc-checkbox>` — Nulweld Components checkbox with SVG checkmark/indeterminate dash.
 */

import { h, Component, signal, getContext } from '../../core/index.js';
import { cx, unwrap, isSignalLike, toChildren, FieldContext } from './shared.js';

/**
 * Nulweld `<nc-checkbox>` with SVG checkmark/indeterminate dash and hidden overlay `<input>`.
 * Supports controlled (`checked` Signal or `checked` + `onChange`) and uncontrolled usage,
 * plus automatic `FieldContext` wiring. Calls `onChange(checked, event)`.
 *
 * @param {{
 *   checked?: boolean | { value: boolean, peek: () => boolean },
 *   defaultChecked?: boolean,
 *   indeterminate?: boolean | { value: boolean, peek: () => boolean },
 *   disabled?: boolean | { value: boolean, peek: () => boolean },
 *   status?: 'default' | 'success' | 'warning' | 'danger',
 *   size?: 'sm' | 'md' | 'lg',
 *   label?: any,
 *   labelPosition?: 'left' | 'right',
 *   id?: string,
 *   name?: string,
 *   ariaLabel?: string,
 *   onChange?: (checked: boolean, event: any) => void,
 *   children?: any,
 *   class?: string,
 *   className?: string,
 *   [key: string]: any
 * }} [props]
 */
export class NcCheckbox extends Component {
  /** @type {{ current: any }} */
  inputRef = { current: null };
  internalChecked = signal(false);
  _indeterminate = false;

  onInit() {
    const props = this.props || {};
    this.internalChecked.value = Boolean(unwrap(props.checked ?? props.defaultChecked ?? false));
  }

  /** @param {Record<string, { previousValue: unknown, currentValue: unknown }>} changes */
  onChanges(changes) {
    if (
      changes?.checked &&
      changes.checked.currentValue !== undefined &&
      !isSignalLike(changes.checked.currentValue)
    ) {
      this.internalChecked.value = Boolean(changes.checked.currentValue);
    }
  }

  _syncIndeterminate() {
    if (this.inputRef.current) {
      this.inputRef.current.indeterminate = this._indeterminate;
    }
  }

  afterViewInit() {
    this._syncIndeterminate();
  }

  afterViewChecked() {
    this._syncIndeterminate();
  }

  render() {
    const {
      checked,
      defaultChecked,
      indeterminate = false,
      disabled = false,
      status = 'default',
      size = 'md',
      label,
      labelPosition = 'right',
      id,
      name,
      ariaLabel,
      onChange,
      children,
      class: cls,
      className,
      ...rest
    } = this.props || {};

    const field = getContext(FieldContext);
    const isControlled =
      checked !== undefined && (isSignalLike(checked) || typeof onChange === 'function');
    const isChecked = isControlled ? Boolean(unwrap(checked)) : this.internalChecked.value;
    const isIndeterminate = Boolean(unwrap(indeterminate));
    const isDisabled = Boolean(unwrap(disabled));
    this._indeterminate = isIndeterminate;

    const resolvedId = id ?? field?.forId;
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

    /** @param {any} event */
    const handleChange = (event) => {
      if (isDisabled) return;
      const nextChecked = Boolean(event?.target?.checked);
      if (!isControlled) {
        this.internalChecked.value = nextChecked;
      }
      if (typeof onChange === 'function') {
        onChange(nextChecked, event);
      }
      if (event?.target) {
        if (isControlled) {
          event.target.checked = Boolean(unwrap((this.props || {}).checked));
        }
        event.target.indeterminate = Boolean(unwrap((this.props || {}).indeterminate ?? false));
      }
    };

    const labelNodes = label !== undefined && label !== null && label !== false ? [label] : toChildren(children);

    /** @type {Record<string, any>} */
    const labelExtraProps = {};
    /** @type {Record<string, any>} */
    const inputExtraProps = {};
    for (const [k, v] of Object.entries(rest)) {
      if (
        k === 'value' ||
        k === 'required' ||
        k === 'readonly' ||
        k === 'readOnly' ||
        k === 'tabindex' ||
        k === 'tabIndex' ||
        k === 'form' ||
        k === 'autofocus' ||
        k === 'autoFocus' ||
        k === 'onFocus' ||
        k === 'onBlur' ||
        k === 'onKeyDown' ||
        k === 'onKeyUp' ||
        k.startsWith('aria-')
      ) {
        inputExtraProps[k] = v;
      } else {
        labelExtraProps[k] = v;
      }
    }

    const isRequired =
      inputExtraProps.required !== undefined ? inputExtraProps.required : (field?.required || undefined);
    const ariaDescribedBy = inputExtraProps['aria-describedby'] ?? field?.describedById;
    const ariaInvalid =
      inputExtraProps['aria-invalid'] ??
      (effectiveStatus === 'danger' || field?.invalid ? 'true' : undefined);
    const ariaLabelledBy =
      inputExtraProps['aria-labelledby'] ??
      (!inputExtraProps['aria-label'] && !ariaLabel && labelNodes.length === 0 && !resolvedId
        ? field?.labelId
        : undefined);
    const hostProps = inputExtraProps['aria-hidden'] === 'true' ? { 'aria-hidden': 'true' } : null;

    return h(
      'nc-checkbox',
      hostProps,
      h(
        'label',
        {
          ...labelExtraProps,
          class: cx(
            'nc-checkbox',
            `nc-checkbox-${size}`,
            isChecked && !isIndeterminate && 'nc-checkbox-checked',
            isIndeterminate && 'nc-checkbox-indeterminate',
            isDisabled && 'nc-checkbox-disabled',
            effectiveStatus && effectiveStatus !== 'default' && `nc-checkbox-${effectiveStatus}`,
            labelPosition === 'left' && 'nc-checkbox-label-left',
            cls,
            className,
          ),
        },
        h(
          'span',
          { class: 'nc-checkbox-box', 'aria-hidden': 'true' },
          isIndeterminate
            ? h(
                'svg',
                { class: 'nc-checkbox-icon', width: '10', height: '10', viewBox: '0 0 10 10', fill: 'none' },
                h('path', {
                  d: 'M2 5H8',
                  stroke: 'currentColor',
                  'stroke-width': '1.75',
                  'stroke-linecap': 'round',
                }),
              )
            : isChecked
              ? h(
                  'svg',
                  { class: 'nc-checkbox-icon', width: '10', height: '10', viewBox: '0 0 10 10', fill: 'none' },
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
        h('input', {
          ...inputExtraProps,
          ref: this.inputRef,
          id: resolvedId,
          name,
          type: 'checkbox',
          class: 'nc-checkbox-input',
          checked: isChecked,
          disabled: isDisabled,
          required: isRequired,
          'aria-checked': inputExtraProps['aria-checked'] ?? (isIndeterminate ? 'mixed' : undefined),
          'aria-label': inputExtraProps['aria-label'] ?? (ariaLabel || undefined),
          'aria-labelledby': ariaLabelledBy,
          'aria-describedby': ariaDescribedBy,
          'aria-invalid': ariaInvalid,
          onChange: handleChange,
        }),
        labelNodes.length > 0 ? h('span', { class: 'nc-checkbox-label' }, ...labelNodes) : null,
      ),
    );
  }
}
