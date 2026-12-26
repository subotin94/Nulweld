// @ts-check
/**
 * `RcTooltip` — Resolve tooltip wrapper (`rc-tooltip-panel` + `.rc-tooltip-bubble`).
 */

import { h, useState, useEffect, useRef } from '../../core/index.js';
import { cx, unwrap, toChildren, nextInstanceId, cloneVNodeWithProps } from './shared.js';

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
export function RcTooltip(props = { text: '' }) {
  const {
    text = '',
    position = 'top',
    disabled = false,
    children,
    class: cls,
    className,
    ...rest
  } = props;

  const [visible, setVisible] = useState(false);
  const tooltipIdRef = useRef(/** @type {string | null} */ (null));
  if (tooltipIdRef.current === null) {
    tooltipIdRef.current = nextInstanceId('rc-tooltip');
  }
  const tooltipId = tooltipIdRef.current;

  const resolvedText = unwrap(text);
  const hasText =
    resolvedText !== undefined &&
    resolvedText !== null &&
    resolvedText !== false &&
    resolvedText !== '';
  const isDisabled = Boolean(unwrap(disabled)) || !hasText;
  const isVisible = visible && !isDisabled;

  const show = () => {
    if (!isDisabled) setVisible(true);
  };
  const hide = () => setVisible(false);

  useEffect(() => {
    if (!isVisible || typeof document === 'undefined' || typeof document.addEventListener !== 'function') return;
    /** @param {any} e */
    function onDocKeyDown(e) {
      if (e.key === 'Escape') {
        setVisible(false);
      }
    }
    document.addEventListener('keydown', onDocKeyDown);
    return () => {
      if (typeof document.removeEventListener === 'function') {
        document.removeEventListener('keydown', onDocKeyDown);
      }
    };
  }, [isVisible]);

  /** @param {any} e */
  const handleKeyDown = (e) => {
    if (e.key === 'Escape' && isVisible) {
      setVisible(false);
    }
  };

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
