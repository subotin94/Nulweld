// @ts-check
/**
 * `<nc-toggle>` — Nulweld Components switch control.
 */

import { h, getContext } from '../../core/index.js';
import { cx, unwrap, toChildren, FieldContext } from './shared.js';

/**
 * Nulweld `<nc-toggle>` switch (`role="switch"`). Calls `onChange(checked, event)`.
 *
 * @param {{
 *   checked?: boolean,
 *   disabled?: boolean,
 *   size?: 'sm' | 'md' | 'lg',
 *   label?: any,
 *   labelPosition?: 'left' | 'right',
 *   id?: string,
 *   onChange?: (checked: boolean, event: any) => void,
 *   children?: any,
 *   class?: string,
 *   className?: string,
 *   [key: string]: any
 * }} [props]
 */
export function NcToggle(props = {}) {
  const {
    checked = false,
    disabled = false,
    size = 'md',
    label,
    labelPosition = 'right',
    id,
    onChange,
    children,
    class: cls,
    className,
    ...rest
  } = props;

  const isChecked = Boolean(unwrap(checked));
  const isDisabled = Boolean(unwrap(disabled));

  /** @param {any} event */
  function toggle(event) {
    if (isDisabled) return;
    if (typeof onChange === 'function') {
      onChange(!isChecked, event);
    }
  }

  /** @param {any} event */
  function handleKeyDown(event) {
    if (event.key === ' ' || event.key === 'Spacebar' || event.key === 'Enter') {
      event.preventDefault();
      toggle(event);
    }
  }

  const field = getContext(FieldContext);
  const resolvedId = id ?? field?.forId;
  const labelNodes = label !== undefined && label !== null && label !== false ? [label] : toChildren(children);
  const derivedAriaLabel =
    rest['aria-label'] ??
    (rest['aria-labelledby']
      ? undefined
      : typeof label === 'string' && label.trim()
        ? label.trim()
        : undefined);

  return h(
    'nc-toggle',
    {
      ...rest,
      id: resolvedId,
      role: 'switch',
      'aria-checked': isChecked ? 'true' : 'false',
      'aria-disabled': isDisabled ? 'true' : undefined,
      'aria-label': derivedAriaLabel,
      'aria-labelledby':
        rest['aria-labelledby'] ??
        (derivedAriaLabel || labelNodes.length > 0 ? undefined : field?.labelId),
      'aria-describedby': rest['aria-describedby'] ?? field?.describedById,
      tabindex: isDisabled ? undefined : 0,
      class: cx(
        'nc-toggle',
        `nc-toggle-${size}`,
        isChecked && 'nc-toggle-checked',
        isDisabled && 'nc-toggle-disabled',
        labelPosition === 'left' && 'nc-toggle-label-left',
        cls,
        className,
      ),
      onClick: toggle,
      onKeyDown: handleKeyDown,
    },
    h(
      'span',
      { class: 'nc-toggle-track', 'aria-hidden': 'true' },
      h('span', { class: 'nc-toggle-thumb' }),
    ),
    labelNodes.length > 0 ? h('span', { class: 'nc-toggle-label' }, ...labelNodes) : null,
  );
}
