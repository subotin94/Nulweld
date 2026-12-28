// @ts-check
/**
 * `<nc-slider>` — Nulweld Components range slider control.
 */

import { h, Component, signal, getContext } from '../../core/index.js';
import { cx, unwrap, isSignalLike, FieldContext } from './shared.js';

/**
 * Nulweld `<nc-slider>` range control with visual track fill, optional value row, and ticks.
 * Calls `onChange(value, event)`.
 *
 * @param {{
 *   value?: number,
 *   min?: number,
 *   max?: number,
 *   step?: number,
 *   disabled?: boolean,
 *   size?: 'sm' | 'md' | 'lg',
 *   showValue?: boolean,
 *   showTicks?: boolean,
 *   unit?: string,
 *   status?: 'default' | 'primary' | 'success' | 'warning' | 'danger',
 *   onChange?: (value: number, event: any) => void,
 *   onInput?: (value: number, event: any) => void,
 *   class?: string,
 *   className?: string,
 *   [key: string]: any
 * }} [props]
 */
export class NcSlider extends Component {
  internalVal = signal(0);

  onInit() {
    const { value, min = 0, max = 100 } = this.props || {};
    const minNum = Number.isFinite(Number(min)) ? Number(min) : 0;
    const maxNum = Number.isFinite(Number(max)) ? Number(max) : 100;
    const clamp = (/** @type {number} */ v) => Math.min(maxNum, Math.max(minNum, v));
    this.internalVal.value = value !== undefined ? clamp(Number(unwrap(value)) || 0) : minNum;
  }

  /** @param {Record<string, { previousValue: unknown, currentValue: unknown }>} changes */
  onChanges(changes) {
    if (
      changes?.value &&
      changes.value.currentValue !== undefined &&
      !isSignalLike(changes.value.currentValue)
    ) {
      const { min = 0, max = 100 } = this.props || {};
      const minNum = Number.isFinite(Number(min)) ? Number(min) : 0;
      const maxNum = Number.isFinite(Number(max)) ? Number(max) : 100;
      const clamp = (/** @type {number} */ v) => Math.min(maxNum, Math.max(minNum, v));
      this.internalVal.value = clamp(Number(changes.value.currentValue) || 0);
    }
  }

  render() {
    const {
      value,
      min = 0,
      max = 100,
      step = 1,
      disabled = false,
      size = 'md',
      showValue = false,
      showTicks = false,
      unit = '',
      status = 'default',
      onChange,
      onInput,
      class: cls,
      className,
      ...rest
    } = this.props || {};

    const field = getContext(FieldContext);
    const isDisabled = Boolean(unwrap(disabled));
    const minNum = Number.isFinite(Number(min)) ? Number(min) : 0;
    const maxNum = Number.isFinite(Number(max)) ? Number(max) : 100;
    const rawStep = Number(step);
    const stepNum = Number.isFinite(rawStep) && rawStep > 0 ? rawStep : 1;
    const clamp = (/** @type {number} */ v) => Math.min(maxNum, Math.max(minNum, v));

    const isControlled =
      value !== undefined &&
      (typeof onChange === 'function' || typeof onInput === 'function' || isSignalLike(value));
    const currentVal = clamp(isControlled ? Number(unwrap(value)) || 0 : this.internalVal.value);

    const range = maxNum - minNum;
    const fillPercent = range === 0 ? 0 : Math.max(0, Math.min(100, ((currentVal - minNum) / range) * 100));

    const MAX_SLIDER_TICKS = 100;
    /** @type {Array<{ value: number, percent: number }>} */
    const ticks = [];
    if (showTicks && Number.isFinite(range) && range > 0 && stepNum > 0) {
      const rawSteps = Math.floor(range / stepNum);
      if (rawSteps > 0 && rawSteps <= MAX_SLIDER_TICKS) {
        for (let i = 0; i <= rawSteps; i++) {
          const v = Math.min(maxNum, Math.round((minNum + i * stepNum) * 1e9) / 1e9);
          ticks.push({ value: v, percent: ((v - minNum) / range) * 100 });
        }
      } else if (rawSteps > MAX_SLIDER_TICKS) {
        for (let i = 0; i <= MAX_SLIDER_TICKS; i++) {
          const frac = i / MAX_SLIDER_TICKS;
          const v = Math.round((minNum + frac * range) * 1e9) / 1e9;
          ticks.push({ value: v, percent: frac * 100 });
        }
      }
    }

    /** @param {any} event */
    const handleInput = (event) => {
      if (isDisabled) return;
      const raw = parseFloat(event?.target?.value);
      const next = clamp(Number.isNaN(raw) ? minNum : raw);
      if (!isControlled) {
        this.internalVal.value = next;
      }
      if (typeof onInput === 'function') onInput(next, event);
      if (typeof onChange === 'function') onChange(next, event);
    };

    /** @type {Record<string, any>} */
    const wrapperProps = {};
    /** @type {Record<string, any>} */
    const inputExtraProps = {};
    for (const [k, v] of Object.entries(rest)) {
      if (
        k === 'id' ||
        k === 'name' ||
        k === 'tabindex' ||
        k === 'tabIndex' ||
        k === 'required' ||
        k === 'form' ||
        k === 'autofocus' ||
        k === 'autoFocus' ||
        k.startsWith('aria-')
      ) {
        inputExtraProps[k] = v;
      } else {
        wrapperProps[k] = v;
      }
    }

    const resolvedId = inputExtraProps.id ?? field?.forId;

    return h(
      'nc-slider',
      null,
      h(
        'div',
        {
          ...wrapperProps,
          class: cx(
            'nc-slider',
            `nc-slider-${size}`,
            isDisabled && 'nc-slider-disabled',
            status && status !== 'default' && `nc-slider-${status}`,
            cls,
            className,
          ),
        },
        showValue
          ? h(
              'div',
              { class: 'nc-slider-value-row' },
              h('span', { class: 'nc-slider-min-label' }, `${minNum}${unit}`),
              h('span', { class: 'nc-slider-current-value' }, `${currentVal}${unit}`),
              h('span', { class: 'nc-slider-max-label' }, `${maxNum}${unit}`),
            )
          : null,
        h(
          'div',
          { class: 'nc-slider-track-wrapper' },
          h(
            'div',
            { class: 'nc-slider-track', 'aria-hidden': 'true' },
            h('div', { class: 'nc-slider-fill', style: { width: `${fillPercent}%` } }),
          ),
          showTicks
            ? h(
                'div',
                { class: 'nc-slider-ticks', 'aria-hidden': 'true' },
                ...ticks.map((t, i) =>
                  h('span', {
                    key: `${i}-${t.value}`,
                    class: cx('nc-slider-tick', t.value <= currentVal && 'nc-slider-tick-active'),
                    style: { left: `${t.percent}%` },
                  }),
                ),
              )
            : null,
          h('input', {
            'aria-valuemin': minNum,
            'aria-valuemax': maxNum,
            'aria-valuenow': currentVal,
            'aria-valuetext': `${currentVal}${unit}`,
            'aria-labelledby':
              !inputExtraProps['aria-label'] && !inputExtraProps['aria-labelledby'] && !resolvedId
                ? field?.labelId
                : undefined,
            'aria-describedby': field?.describedById,
            ...inputExtraProps,
            id: resolvedId,
            class: 'nc-slider-input',
            type: 'range',
            min: minNum,
            max: maxNum,
            step: stepNum,
            value: currentVal,
            disabled: isDisabled,
            onInput: handleInput,
          }),
        ),
      ),
    );
  }
}
