// @ts-check
/**
 * `RcTooltip` — Resolve tooltip wrapper (`rc-tooltip-panel` + `.rc-tooltip-bubble`).
 */

import { h, Component, signal, computed, effect } from '../../core/index.js';
import { cx, unwrap, toChildren, createUiId, cloneVNodeWithProps } from './shared.js';

/**
 * Resolve tooltip wrapper displaying `<span class="rc-tooltip-panel rc-tooltip-overlay rc-tooltip-overlay-${position}">`
 * and `<span class="rc-tooltip-bubble">` on mouse hover and keyboard focus.
 * Styled 100% by compiled `rc-tooltip.scss` + `bridge.css` (zero inline styles).
 *
 * @param {{
 *   text: any,
 *   position?: 'top' | 'bottom' | 'left' | 'right',
 *   disabled?: boolean,
 *   children?: any,
 *   class?: string,
 *   className?: string,
 *   [key: string]: any
 * }} [props]
 */
export class RcTooltip extends Component {
  visible = signal(false);
  tooltipId = createUiId('rc-tooltip');
  isVisibleSignal = computed(() => {
    const props = this.props || { text: '' };
    const resolvedText = unwrap(props.text ?? '');
    const hasText =
      resolvedText !== undefined &&
      resolvedText !== null &&
      resolvedText !== false &&
      resolvedText !== '';
    const isDisabled = Boolean(unwrap(props.disabled ?? false)) || !hasText;
    return this.visible.value && !isDisabled;
  });

  afterViewInit() {
    return effect(() => {
      if (!this.isVisibleSignal.value || typeof document === 'undefined' || typeof document.addEventListener !== 'function') return;
      /** @param {any} e */
      const onDocKeyDown = (e) => {
        if (e.key === 'Escape') {
          this.visible.value = false;
        }
      };
      document.addEventListener('keydown', onDocKeyDown);
      return () => {
        if (typeof document.removeEventListener === 'function') {
          document.removeEventListener('keydown', onDocKeyDown);
        }
      };
    });
  }

  render() {
    const {
      text = '',
      position = 'top',
      disabled = false,
      children,
      class: cls,
      className,
      ...rest
    } = this.props || { text: '' };

    const resolvedText = unwrap(text);
    const hasText =
      resolvedText !== undefined &&
      resolvedText !== null &&
      resolvedText !== false &&
      resolvedText !== '';
    const isDisabled = Boolean(unwrap(disabled)) || !hasText;
    const isVisible = this.visible.value && !isDisabled;

    const show = () => {
      if (!isDisabled) this.visible.value = true;
    };
    const hide = () => {
      this.visible.value = false;
    };

    /** @param {any} e */
    const handleKeyDown = (e) => {
      if (e.key === 'Escape' && isVisible) {
        this.visible.value = false;
      }
    };

    const tooltipId = this.tooltipId;
    const childList = toChildren(children);
    let renderedChildren = childList;
    let attachDescribedByToHost = false;

    if (childList.length === 1 && childList[0] && typeof childList[0] === 'object' && childList[0].type) {
      const existing = childList[0].props?.['aria-describedby'];
      const mergedDescribedBy = isVisible
        ? existing
          ? `${existing} ${tooltipId}`
          : tooltipId
        : existing;
      renderedChildren = [
        cloneVNodeWithProps(childList[0], {
          'aria-describedby': mergedDescribedBy,
        }),
      ];
    } else if (isVisible) {
      attachDescribedByToHost = true;
    }

    return h(
      'span',
      {
        ...rest,
        'aria-describedby': attachDescribedByToHost
          ? rest['aria-describedby']
            ? `${rest['aria-describedby']} ${tooltipId}`
            : tooltipId
          : rest['aria-describedby'],
        class: cx('rc-tooltip-host', cls, className),
        onMouseEnter: show,
        onMouseLeave: hide,
        onFocusIn: show,
        onFocusOut: hide,
        onKeyDown: handleKeyDown,
      },
      ...renderedChildren,
      isVisible
        ? h(
            'span',
            {
              id: tooltipId,
              class: cx('rc-tooltip-panel', 'rc-tooltip-overlay', `rc-tooltip-overlay-${position}`),
              role: 'tooltip',
            },
            h('span', { class: 'rc-tooltip-bubble' }, resolvedText),
          )
        : null,
    );
  }
}
