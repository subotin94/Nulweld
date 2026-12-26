// @ts-check
/**
 * `<rc-checkbox>` — 1:1 Resolve Components checkbox with SVG checkmark/indeterminate dash.
 */

import { h, Component } from '../../core/index.js';
import { cx, unwrap, toChildren } from './shared.js';

/**
 * 1:1 Resolve `<rc-checkbox>` with SVG checkmark/indeterminate dash and hidden overlay `<input>`.
 * Calls `onChange(checked, event)`.
 *
 * @param {{
 *   checked?: boolean,
 *   indeterminate?: boolean,
 *   disabled?: boolean,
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
export class RcCheckbox extends Component {
  /** @type {{ current: any }} */
  inputRef = { current: null };
  _indeterminate = false;

  _syncIndeterminate() {
    if (this.inputRef.current) {
      this.inputRef.current.indeterminate = this._indeterminate;
    }
  }

  afterViewChecked() {
    this._syncIndeterminate();
  }

  render() {
    const {
      checked = false,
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

    const isChecked = Boolean(unwrap(checked));
    const isIndeterminate = Boolean(unwrap(indeterminate)) && !isChecked;
    const isDisabled = Boolean(unwrap(disabled));
    this._indeterminate = isIndeterminate;

    /** @param {any} event */
    const handleChange = (event) => {
      if (isDisabled) return;
      if (typeof onChange === 'function') {
        onChange(Boolean(event?.target?.checked), event);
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

    return h(
      'rc-checkbox',
      null,
      h(
        'label',
        {
          ...labelExtraProps,
          class: cx(
            'rc-checkbox',
            `rc-checkbox-${size}`,
            isChecked && 'rc-checkbox-checked',
            isIndeterminate && 'rc-checkbox-indeterminate',
            isDisabled && 'rc-checkbox-disabled',
            status && status !== 'default' && `rc-checkbox-${status}`,
            labelPosition === 'left' && 'rc-checkbox-label-left',
            cls,
            className,
          ),
        },
        h(
          'span',
          { class: 'rc-checkbox-box', 'aria-hidden': 'true' },
          isChecked
            ? h(
                'svg',
                { class: 'rc-checkbox-icon', width: '10', height: '10', viewBox: '0 0 10 10', fill: 'none' },
                h('path', {
                  d: 'M1.5 5L3.75 7.5L8.5 2.5',
                  stroke: 'currentColor',
                  'stroke-width': '1.75',
                  'stroke-linecap': 'round',
                  'stroke-linejoin': 'round',
                }),
              )
            : isIndeterminate
              ? h(
                  'svg',
                  { class: 'rc-checkbox-icon', width: '10', height: '10', viewBox: '0 0 10 10', fill: 'none' },
                  h('path', {
                    d: 'M2 5H8',
                    stroke: 'currentColor',
                    'stroke-width': '1.75',
                    'stroke-linecap': 'round',
                  }),
                )
              : null,
        ),
        h('input', {
          ...inputExtraProps,
          ref: this.inputRef,
          id,
          name,
          type: 'checkbox',
          class: 'rc-checkbox-input',
          checked: isChecked,
          disabled: isDisabled,
          'aria-label': inputExtraProps['aria-label'] ?? (ariaLabel || undefined),
          onChange: handleChange,
        }),
        labelNodes.length > 0 ? h('span', { class: 'rc-checkbox-label' }, ...labelNodes) : null,
      ),
    );
  }
}
