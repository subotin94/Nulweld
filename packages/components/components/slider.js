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
/**
 * Count decimal places in a finite number (including scientific notation like `1e-4`).
 * @param {number} n
 * @returns {number}
 */
function countDecimals(n) {
  if (!Number.isFinite(n)) return 0;
  const s = String(n).toLowerCase();
  const expIdx = s.indexOf('e');
  let mantissa = s;
  let exp = 0;
  if (expIdx !== -1) {
    mantissa = s.slice(0, expIdx);
    exp = parseInt(s.slice(expIdx + 1), 10) || 0;
  }
  const dotIdx = mantissa.indexOf('.');
  const fracLen = dotIdx === -1 ? 0 : mantissa.length - dotIdx - 1;
  return Math.max(0, fracLen - exp);
}

/**
 * Normalize a numeric slider value to avoid IEEE-754 decimal drift (e.g. `0.30000000000000004` -> `0.3`)
 * while preserving exact `max` reachability even when `(max - min)` is not evenly divisible by `step`.
 * @param {number} raw
 * @param {number} minNum
 * @param {number} maxNum
 * @param {number} stepNum
 * @returns {number}
 */
function normalizeSliderValue(raw, minNum, maxNum, stepNum) {
  const clamped = Math.min(maxNum, Math.max(minNum, raw));
  if (clamped >= maxNum) return maxNum;
  if (clamped <= minNum) return minNum;
  const precision = Math.min(10, Math.max(countDecimals(stepNum), countDecimals(minNum), countDecimals(maxNum)));
  const factor = 10 ** precision;
  const rounded = Math.round(clamped * factor) / factor;
  return Math.min(maxNum, Math.max(minNum, rounded));
}

/**
 * Return true when `range` (`max - min`) is evenly divisible by `stepNum` within float tolerance.
 * @param {number} range
 * @param {number} stepNum
 * @returns {boolean}
 */
function isStepDivisible(range, stepNum) {
  if (!Number.isFinite(range) || !Number.isFinite(stepNum) || range <= 0 || stepNum <= 0) {
    return true;
  }
  const ratio = range / stepNum;
  const nearest = Math.round(ratio);
  return nearest >= 1 && Math.abs(ratio - nearest) <= 1e-9 * Math.max(1, nearest);
}

/**
 * Snap a numeric slider value to the nearest valid stop in `{ min + k * step } ∪ { max }`.
 * Used when `(max - min)` is not evenly divisible by `step` so native `<input type="range" step="any">`
 * can genuinely reach `max` while still snapping pointer drags to step increments plus `max`.
 * @param {number} raw
 * @param {number} minNum
 * @param {number} maxNum
 * @param {number} stepNum
 * @returns {number}
 */
function snapSliderValue(raw, minNum, maxNum, stepNum) {
  const clamped = Math.min(maxNum, Math.max(minNum, raw));
  if (clamped <= minNum) return minNum;
  if (clamped >= maxNum) return maxNum;
  const tol = 1e-9 * Math.max(1, Math.abs(maxNum - minNum) / stepNum);
  const kLow = Math.max(0, Math.floor((clamped - minNum) / stepNum + tol));
  const lower = normalizeSliderValue(minNum + kLow * stepNum, minNum, maxNum, stepNum);
  const upperRaw = minNum + (kLow + 1) * stepNum;
  const upper = upperRaw >= maxNum ? maxNum : normalizeSliderValue(upperRaw, minNum, maxNum, stepNum);
  return Math.abs(upper - clamped) <= Math.abs(clamped - lower) ? upper : lower;
}

/**
 * Advance or decrement a slider value by `deltaSteps` stops along `{ min + k * step } ∪ { max }`.
 * @param {number} currentVal
 * @param {number} deltaSteps
 * @param {number} minNum
 * @param {number} maxNum
 * @param {number} stepNum
 * @returns {number}
 */
function stepSliderValue(currentVal, deltaSteps, minNum, maxNum, stepNum) {
  if (deltaSteps === 0) return normalizeSliderValue(currentVal, minNum, maxNum, stepNum);
  const eps = 1e-9 * Math.max(1e-12, stepNum);
  const tol = 1e-9 * Math.max(1, Math.abs(maxNum - minNum) / stepNum);
  if (deltaSteps > 0) {
    if (currentVal >= maxNum - eps) return maxNum;
    const k = Math.max(0, Math.floor((currentVal - minNum) / stepNum + tol));
    const candidate = minNum + (k + deltaSteps) * stepNum;
    if (candidate >= maxNum - eps) return maxNum;
    return normalizeSliderValue(candidate, minNum, maxNum, stepNum);
  }
  if (currentVal <= minNum + eps) return minNum;
  const k = Math.max(0, Math.ceil((currentVal - minNum) / stepNum - tol) + deltaSteps);
  return normalizeSliderValue(minNum + k * stepNum, minNum, maxNum, stepNum);
}

export class NcSlider extends Component {
  internalVal = signal(0);

  onInit() {
    const { value, min = 0, max = 100, step = 1 } = this.props || {};
    const rawMin = Number.isFinite(Number(min)) ? Number(min) : 0;
    const rawMax = Number.isFinite(Number(max)) ? Number(max) : 100;
    const minNum = Math.min(rawMin, rawMax);
    const maxNum = Math.max(rawMin, rawMax);
    const rawStep = Number(step);
    const stepNum = Number.isFinite(rawStep) && rawStep > 0 ? rawStep : 1;
    const parsed = value !== undefined ? Number(unwrap(value)) : NaN;
    this.internalVal.value = Number.isFinite(parsed)
      ? normalizeSliderValue(parsed, minNum, maxNum, stepNum)
      : minNum;
  }

  /** @param {Record<string, { previousValue: unknown, currentValue: unknown }>} changes */
  onChanges(changes) {
    if (
      changes?.value &&
      changes.value.currentValue !== undefined &&
      !isSignalLike(changes.value.currentValue)
    ) {
      const { min = 0, max = 100, step = 1 } = this.props || {};
      const rawMin = Number.isFinite(Number(min)) ? Number(min) : 0;
      const rawMax = Number.isFinite(Number(max)) ? Number(max) : 100;
      const minNum = Math.min(rawMin, rawMax);
      const maxNum = Math.max(rawMin, rawMax);
      const rawStep = Number(step);
      const stepNum = Number.isFinite(rawStep) && rawStep > 0 ? rawStep : 1;
      const parsed = Number(changes.value.currentValue);
      this.internalVal.value = Number.isFinite(parsed)
        ? normalizeSliderValue(parsed, minNum, maxNum, stepNum)
        : minNum;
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
    const rawMin = Number.isFinite(Number(min)) ? Number(min) : 0;
    const rawMax = Number.isFinite(Number(max)) ? Number(max) : 100;
    const minNum = Math.min(rawMin, rawMax);
    const maxNum = Math.max(rawMin, rawMax);
    const rawStep = Number(step);
    const stepNum = Number.isFinite(rawStep) && rawStep > 0 ? rawStep : 1;

    const isControlled =
      value !== undefined &&
      (typeof onChange === 'function' || typeof onInput === 'function' || isSignalLike(value));
    const rawCurrent = isControlled ? Number(unwrap(value)) : this.internalVal.value;
    const currentVal = Number.isFinite(rawCurrent)
      ? normalizeSliderValue(rawCurrent, minNum, maxNum, stepNum)
      : minNum;

    const range = maxNum - minNum;
    const isDivisible = isStepDivisible(range, stepNum);
    const fillPercent = range <= 0 ? 0 : Math.max(0, Math.min(100, ((currentVal - minNum) / range) * 100));

    const MAX_SLIDER_TICKS = 100;
    /** @type {Array<{ value: number, percent: number }>} */
    const ticks = [];
    if (showTicks && Number.isFinite(range) && range > 0 && stepNum > 0) {
      const rawSteps = Math.floor(range / stepNum + 1e-9);
      if (rawSteps >= 0 && rawSteps <= MAX_SLIDER_TICKS) {
        for (let i = 0; i <= rawSteps; i++) {
          const v = normalizeSliderValue(minNum + i * stepNum, minNum, maxNum, stepNum);
          ticks.push({ value: v, percent: ((v - minNum) / range) * 100 });
        }
        // Always include the exact max endpoint tick when max is not evenly divisible by step
        const lastTick = ticks[ticks.length - 1];
        if (!lastTick || Math.abs(lastTick.value - maxNum) > 1e-9) {
          ticks.push({ value: maxNum, percent: 100 });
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
      const next = Number.isNaN(raw)
        ? minNum
        : isDivisible
          ? normalizeSliderValue(raw, minNum, maxNum, stepNum)
          : snapSliderValue(raw, minNum, maxNum, stepNum);
      if (!isDivisible) {
        if (event?.target && typeof event.target === 'object') {
          event.target.value = String(next);
        }
        const liveRaw = isControlled ? Number(unwrap(value)) : this.internalVal.peek();
        const liveCurrent = Number.isFinite(liveRaw)
          ? normalizeSliderValue(liveRaw, minNum, maxNum, stepNum)
          : minNum;
        if (next === liveCurrent) return;
      }
      if (!isControlled) {
        this.internalVal.value = next;
      }
      if (typeof onInput === 'function') onInput(next, event);
      if (typeof onChange === 'function') onChange(next, event);
      if (isControlled && event?.target && typeof event.target === 'object') {
        const afterRaw = Number(unwrap((this.props || {}).value));
        const afterCurrent = Number.isFinite(afterRaw)
          ? normalizeSliderValue(afterRaw, minNum, maxNum, stepNum)
          : minNum;
        event.target.value = String(afterCurrent);
      }
    };

    /** @param {any} event */
    const handleKeyDown = (event) => {
      if (isDisabled || isDivisible || !event || event.ctrlKey || event.metaKey || event.altKey) return;
      const key = event.key;
      if (
        key !== 'ArrowRight' &&
        key !== 'ArrowLeft' &&
        key !== 'ArrowUp' &&
        key !== 'ArrowDown' &&
        key !== 'Home' &&
        key !== 'End' &&
        key !== 'PageUp' &&
        key !== 'PageDown'
      ) {
        return;
      }
      if (typeof event.preventDefault === 'function') event.preventDefault();
      const liveRaw = isControlled ? Number(unwrap(value)) : this.internalVal.peek();
      const liveCurrent = Number.isFinite(liveRaw)
        ? normalizeSliderValue(liveRaw, minNum, maxNum, stepNum)
        : minNum;
      const dirEl =
        event?.target && typeof event.target.closest === 'function'
          ? event.target.closest('[dir]')
          : null;
      const dirAttr = dirEl ? String(dirEl.getAttribute?.('dir') ?? '').trim().toLowerCase() : '';
      let isRtl = false;
      if (dirAttr === 'rtl' || dirAttr === 'ltr') {
        isRtl = dirAttr === 'rtl';
      } else if (event?.target && typeof getComputedStyle === 'function') {
        try {
          isRtl = getComputedStyle(event.target)?.direction === 'rtl';
        } catch {
          isRtl = false;
        }
      }
      const pageSteps = Math.max(1, Math.min(10, Math.round(range / (stepNum * 10)) || 1));
      let next = liveCurrent;
      if (key === 'Home') {
        next = minNum;
      } else if (key === 'End') {
        next = maxNum;
      } else if (key === 'ArrowUp' || (key === 'ArrowRight' && !isRtl) || (key === 'ArrowLeft' && isRtl)) {
        next = stepSliderValue(liveCurrent, 1, minNum, maxNum, stepNum);
      } else if (key === 'ArrowDown' || (key === 'ArrowLeft' && !isRtl) || (key === 'ArrowRight' && isRtl)) {
        next = stepSliderValue(liveCurrent, -1, minNum, maxNum, stepNum);
      } else if (key === 'PageUp') {
        next = stepSliderValue(liveCurrent, pageSteps, minNum, maxNum, stepNum);
      } else if (key === 'PageDown') {
        next = stepSliderValue(liveCurrent, -pageSteps, minNum, maxNum, stepNum);
      }
      if (event?.target && typeof event.target === 'object') {
        event.target.value = String(next);
      }
      if (next !== liveCurrent) {
        if (!isControlled) {
          this.internalVal.value = next;
        }
        if (typeof onInput === 'function') onInput(next, event);
        if (typeof onChange === 'function') onChange(next, event);
        if (isControlled && event?.target && typeof event.target === 'object') {
          const afterRaw = Number(unwrap((this.props || {}).value));
          const afterCurrent = Number.isFinite(afterRaw)
            ? normalizeSliderValue(afterRaw, minNum, maxNum, stepNum)
            : minNum;
          event.target.value = String(afterCurrent);
        }
      }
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
                    style: { insetInlineStart: `${t.percent}%` },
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
            step: isDivisible ? stepNum : 'any',
            value: currentVal,
            disabled: isDisabled,
            onInput: handleInput,
            onKeyDown: !isDivisible ? handleKeyDown : undefined,
          }),
        ),
      ),
    );
  }
}
