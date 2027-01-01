// @ts-check
/**
 * @nulweld/components — `NcStepper` (`<nc-stepper>`).
 * Horizontal/vertical multi-step progress and wizard stepper with keyboard navigation,
 * linear/non-linear navigation, and completed/active/error states.
 */

import { h, Component, signal } from '../../core/index.js';
import { cx, unwrap, renderInlineIcon } from './shared.js';
import { NcIcon } from './icon.js';

/**
 * `<nc-stepper>` — Accessible multi-step workflow indicator and wizard controller.
 *
 * @param {{
 *   steps?: Array<{ id?: string, title: any, description?: any, icon?: string, status?: 'pending' | 'active' | 'completed' | 'error', disabled?: boolean }> | { value: any[], peek: () => any[] },
 *   activeStep?: number | { value: number, peek: () => number },
 *   defaultActiveStep?: number,
 *   orientation?: 'horizontal' | 'vertical',
 *   clickable?: boolean,
 *   linear?: boolean,
 *   ariaLabel?: string,
 *   onStepChange?: (index: number, step: any) => void,
 *   class?: string,
 *   className?: string,
 *   [key: string]: any
 * }} [props]
 */
export class NcStepper extends Component {
  internalStep = signal(0);
  /** @type {{ current: any }} */
  hostRef = { current: null };
  pendingFocusIdx = -1;

  onInit() {
    const def = (this.props || {}).defaultActiveStep;
    if (typeof def === 'number' && Number.isFinite(def) && def >= 0) {
      this.internalStep.value = Math.floor(def);
    }
  }

  afterViewChecked() {
    if (this.pendingFocusIdx < 0) return;
    const targetIdx = this.pendingFocusIdx;
    this.pendingFocusIdx = -1;
    const host = this.hostRef.current;
    if (!host || typeof host.querySelector !== 'function') return;
    const btn = host.querySelector(`button[data-step-index="${targetIdx}"]`);
    if (btn && typeof btn.focus === 'function') {
      btn.focus();
    }
  }

  render() {
    const {
      steps = [],
      activeStep,
      defaultActiveStep: _def,
      orientation = 'horizontal',
      clickable = false,
      linear = false,
      ariaLabel = 'Progress steps',
      onStepChange,
      class: cls,
      className,
      ...rest
    } = this.props || {};

    const rawSteps = unwrap(steps);
    const list = Array.isArray(rawSteps) ? rawSteps.filter(Boolean) : [];
    const isHorizontal = String(unwrap(orientation)) !== 'vertical';
    const isControlled = activeStep !== undefined;
    const rawIdx = isControlled ? Number(unwrap(activeStep)) : this.internalStep.value;
    const currentIdx = Number.isFinite(rawIdx) ? Math.max(0, Math.min(list.length, Math.floor(rawIdx))) : 0;

    /** @param {number} targetIdx */
    const canActivate = (targetIdx) => {
      if (!clickable || targetIdx < 0 || targetIdx >= list.length) return false;
      if (list[targetIdx]?.disabled) return false;
      if (linear && targetIdx > currentIdx + 1) return false;
      return true;
    };

    /** @param {number} targetIdx */
    const selectStep = (targetIdx) => {
      if (!canActivate(targetIdx)) return;
      if (!isControlled) this.internalStep.value = targetIdx;
      if (typeof onStepChange === 'function') onStepChange(targetIdx, list[targetIdx]);
    };

    /** @param {any} ev @param {number} idx */
    const handleKeyDown = (ev, idx) => {
      if (!clickable || list.length === 0) return;
      const nextKey = isHorizontal ? 'ArrowRight' : 'ArrowDown';
      const prevKey = isHorizontal ? 'ArrowLeft' : 'ArrowUp';
      let target = -1;
      if (ev.key === nextKey) {
        for (let i = idx + 1; i < list.length; i++) {
          if (canActivate(i)) {
            target = i;
            break;
          }
        }
      } else if (ev.key === prevKey) {
        for (let i = idx - 1; i >= 0; i--) {
          if (canActivate(i)) {
            target = i;
            break;
          }
        }
      } else if (ev.key === 'Home') {
        for (let i = 0; i < list.length; i++) {
          if (canActivate(i)) {
            target = i;
            break;
          }
        }
      } else if (ev.key === 'End') {
        for (let i = list.length - 1; i >= 0; i--) {
          if (canActivate(i)) {
            target = i;
            break;
          }
        }
      }
      if (target >= 0) {
        if (typeof ev.preventDefault === 'function') ev.preventDefault();
        this.pendingFocusIdx = target;
        selectStep(target);
        // Move focus immediately if step was already controlled/unchanged or synchronously re-rendered
        if (this.pendingFocusIdx === target) {
          this.afterViewChecked();
        }
      }
    };

    return h(
      'nc-stepper',
      {
        ...rest,
        ref: this.hostRef,
        role: 'group',
        'aria-label': ariaLabel,
        class: cx('nc-stepper', isHorizontal ? 'nc-stepper-horizontal' : 'nc-stepper-vertical', cls, className),
      },
      h(
        'ol',
        { class: 'nc-stepper-list' },
        ...list.map((step, idx) => {
          const derivedStatus =
            step.status ||
            (idx < currentIdx ? 'completed' : idx === currentIdx ? 'active' : 'pending');
          const isLast = idx === list.length - 1;
          const isStepClickable = canActivate(idx);

          const indicatorContent =
            derivedStatus === 'completed'
              ? renderInlineIcon('checkmark-circle-2')
              : derivedStatus === 'error'
                ? renderInlineIcon('alert-circle')
                : step.icon
                  ? h(NcIcon, { name: step.icon, size: '14px' })
                  : String(idx + 1);

          const triggerEl = isStepClickable
            ? h(
                'button',
                {
                  type: 'button',
                  class: 'nc-step-trigger',
                  'data-step-index': String(idx),
                  'aria-current': derivedStatus === 'active' ? 'step' : undefined,
                  disabled: Boolean(step.disabled),
                  onClick: () => selectStep(idx),
                  onKeyDown: (/** @type {any} */ ev) => handleKeyDown(ev, idx),
                },
                h('span', { class: 'nc-step-indicator', 'aria-hidden': 'true' }, indicatorContent),
                h(
                  'span',
                  { class: 'nc-step-text' },
                  h('span', { class: 'nc-step-title' }, step.title),
                  step.description ? h('span', { class: 'nc-step-desc' }, step.description) : null,
                ),
              )
            : h(
                'div',
                {
                  class: 'nc-step-trigger',
                  role: clickable && !isStepClickable ? 'button' : undefined,
                  'aria-current': derivedStatus === 'active' ? 'step' : undefined,
                  'aria-disabled': clickable && !isStepClickable ? 'true' : undefined,
                },
                h('span', { class: 'nc-step-indicator', 'aria-hidden': 'true' }, indicatorContent),
                h(
                  'span',
                  { class: 'nc-step-text' },
                  h('span', { class: 'nc-step-title' }, step.title),
                  step.description ? h('span', { class: 'nc-step-desc' }, step.description) : null,
                ),
              );

          return h(
            'li',
            {
              key: step.id ?? idx,
              class: cx(
                'nc-step',
                `nc-step-${derivedStatus}`,
                isStepClickable && 'nc-step-clickable',
                step.disabled && 'nc-step-disabled',
              ),
            },
            triggerEl,
            !isLast ? h('span', { class: 'nc-step-connector', 'aria-hidden': 'true' }) : null,
          );
        }),
      ),
    );
  }
}
