// @ts-check
/**
 * `RcField` & `RcInput` (`.rc-field`, `input[rcInput]`, `textarea[rcInput]`).
 */

import { h, Component, signal, getContext } from '../../core/index.js';
import {
  cx,
  unwrap,
  toChildren,
  createUiId,
  cloneVNodeWithProps,
  FieldContext,
} from './shared.js';

/**
 * Golden Resolve form-field wrapper pairing `.rc-field-label`, control slot,
 * and `.rc-field-hint` / `.rc-field-error` / `.rc-field-success-hint` / `.rc-field-warning-hint`.
 *
 * @param {{
 *   label?: any,
 *   forId?: string,
 *   hint?: any,
 *   error?: any,
 *   successHint?: any,
 *   warningHint?: any,
 *   required?: boolean,
 *   children?: any,
 *   class?: string,
 *   className?: string,
 *   [key: string]: any
 * }} [props]
 */
export class RcField extends Component {
  fieldUid = createUiId('rc-field');

  render() {
    const {
      label,
      forId,
      hint,
      error,
      successHint,
      warningHint,
      required = false,
      children,
      class: cls,
      className,
      ...rest
    } = this.props || {};

    const baseId = forId ? String(forId) : this.fieldUid;
    const labelId = label ? `${baseId}-label` : undefined;
    const messageId = error
      ? `${baseId}-error`
      : warningHint
        ? `${baseId}-warning`
        : successHint
          ? `${baseId}-success`
          : hint
            ? `${baseId}-hint`
            : undefined;

    const fieldCtx = {
      labelId,
      describedById: messageId,
      forId,
      required: Boolean(required),
      invalid: Boolean(error),
      error: Boolean(error),
      warningHint: Boolean(warningHint),
      successHint: Boolean(successHint),
    };

    /** Focus non-labelable custom controls (e.g. `<rc-select>`, `<rc-toggle>`) when clicking `<label>`. */
    const handleLabelClick = () => {
      if (!forId || typeof document === 'undefined' || typeof document.getElementById !== 'function') return;
      const target = document.getElementById(forId);
      if (
        target &&
        typeof target.tagName === 'string' &&
        target.tagName.includes('-') &&
        typeof target.focus === 'function'
      ) {
        target.focus();
      }
    };

    const normalizedChildren = toChildren(children).map((child) => {
      if (
        labelId &&
        child &&
        typeof child === 'object' &&
        typeof child.type === 'string' &&
        (child.type.includes('-') || child.props?.role) &&
        !child.props?.['aria-labelledby'] &&
        !child.props?.['aria-label']
      ) {
        return cloneVNodeWithProps(child, {
          'aria-labelledby': labelId,
          ...(messageId && !child.props?.['aria-describedby'] ? { 'aria-describedby': messageId } : {}),
        });
      }
      return child;
    });

    return h(
      FieldContext.Provider,
      { value: fieldCtx },
      h(
        'div',
        { ...rest, class: cx('rc-field', cls, className) },
        label
          ? h(
              'label',
              { id: labelId, class: 'rc-field-label', for: forId, onClick: forId ? handleLabelClick : undefined },
              label,
              required ? h('span', { class: 'rc-field-required', 'aria-hidden': 'true' }, '*') : null,
            )
          : null,
        ...normalizedChildren,
        error
          ? h('span', { id: messageId, class: 'rc-field-error', role: 'alert' }, error)
          : warningHint
            ? h('span', { id: messageId, class: 'rc-field-warning-hint' }, warningHint)
            : successHint
              ? h('span', { id: messageId, class: 'rc-field-success-hint' }, successHint)
              : hint
                ? h('span', { id: messageId, class: 'rc-field-hint' }, hint)
                : null,
      ),
    );
  }
}

/**
 * 1:1 Resolve `RcInputDirective` (`<input rcInput>` / `<textarea rcInput>`).
 *
 * @param {{
 *   id?: string,
 *   type?: string,
 *   multiline?: boolean,
 *   rows?: number,
 *   value?: any,
 *   placeholder?: string,
 *   status?: 'default' | 'success' | 'danger' | 'warning',
 *   size?: 'sm' | 'md' | 'lg',
 *   disabled?: boolean,
 *   onInput?: (event: Event) => void,
 *   onChange?: (event: Event) => void,
 *   onFocus?: (event: FocusEvent) => void,
 *   onBlur?: (event: FocusEvent) => void,
 *   class?: string,
 *   className?: string,
 *   [key: string]: any
 * }} [props]
 */
export class RcInput extends Component {
  focused = signal(false);

  render() {
    const props = this.props || {};
    const {
      id,
      type = 'text',
      multiline = false,
      rows,
      value,
      placeholder,
      status = 'default',
      size = 'md',
      disabled = false,
      onInput,
      onChange,
      onFocus,
      onBlur,
      class: cls,
      className,
      ...rest
    } = props;

    const field = getContext(FieldContext);
    const isFocused = this.focused.value;

    const isTextarea = Boolean(multiline) || type === 'textarea';
    const hasValueProp = 'value' in props && value !== undefined;
    const resolvedValue = hasValueProp ? (unwrap(value) ?? '') : undefined;
    const isDisabled = Boolean(unwrap(disabled));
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

    const inputClass = cx(
      'rc-input',
      `rc-input-${size}`,
      effectiveStatus && effectiveStatus !== 'default' && `rc-input-${effectiveStatus}`,
      isFocused && 'rc-input-focused',
      isTextarea && 'rc-input-textarea',
      cls,
      className,
    );

    const ariaLabelledBy =
      rest['aria-labelledby'] ?? (!rest['aria-label'] && !resolvedId ? field?.labelId : undefined);
    const ariaDescribedBy = rest['aria-describedby'] ?? field?.describedById;
    const ariaInvalid =
      rest['aria-invalid'] ?? (effectiveStatus === 'danger' || field?.invalid ? 'true' : undefined);
    const isRequired = rest.required !== undefined ? rest.required : (field?.required || undefined);

    /** @param {any} e */
    const handleFocus = (e) => {
      this.focused.value = true;
      if (typeof onFocus === 'function') onFocus(e);
    };

    /** @param {any} e */
    const handleBlur = (e) => {
      this.focused.value = false;
      if (typeof onBlur === 'function') onBlur(e);
    };

    if (isTextarea) {
      return h(
        'textarea',
        {
          ...rest,
          rcInput: '',
          id: resolvedId,
          rows,
          class: inputClass,
          value: resolvedValue,
          placeholder,
          disabled: isDisabled,
          required: isRequired,
          'aria-labelledby': ariaLabelledBy,
          'aria-describedby': ariaDescribedBy,
          'aria-invalid': ariaInvalid,
          onInput,
          onChange,
          onFocus: handleFocus,
          onBlur: handleBlur,
        },
        resolvedValue !== undefined ? String(resolvedValue) : undefined,
      );
    }

    return h('input', {
      ...rest,
      rcInput: '',
      id: resolvedId,
      type,
      class: inputClass,
      value: resolvedValue,
      placeholder,
      disabled: isDisabled,
      required: isRequired,
      'aria-labelledby': ariaLabelledBy,
      'aria-describedby': ariaDescribedBy,
      'aria-invalid': ariaInvalid,
      onInput,
      onChange,
      onFocus: handleFocus,
      onBlur: handleBlur,
    });
  }
}
