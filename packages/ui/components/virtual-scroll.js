// @ts-check
/**
 * @nulweld/ui — RcVirtualScroll (`<rc-virtual-scroll-viewport>`).
 * 1:1 Resolve Components O(1) fixed-height virtualized list with overscan,
 * resize responsiveness, range change notifications, and deterministic SSR.
 * Zero external dependencies; browser-safe.
 */

import { h, useState, useEffect, useRef } from '../../core/index.js';
import { cx, unwrap } from './shared.js';

/**
 * Resolve numeric pixel height fallback from a number or CSS string.
 * @param {number | string | undefined} height
 * @returns {number}
 */
function parseNumericHeight(height) {
  if (typeof height === 'number' && Number.isFinite(height) && height > 0) {
    return height;
  }
  if (typeof height === 'string') {
    const pxMatch = /^(\d+(?:\.\d+)?)px$/i.exec(height.trim());
    if (pxMatch) return Math.max(1, Number(pxMatch[1]));
    const numMatch = /^(\d+(?:\.\d+)?)$/.exec(height.trim());
    if (numMatch) return Math.max(1, Number(numMatch[1]));
  }
  return 320;
}

/**
 * Convert numeric or safe CSS length string into a style value.
 * @param {number | string | undefined} val
 * @returns {string}
 */
function toCssHeight(val) {
  if (typeof val === 'number' && Number.isFinite(val) && val > 0) {
    return `${val}px`;
  }
  if (typeof val === 'string') {
    const trimmed = val.trim();
    if (trimmed && !/[;{}\n\r]/.test(trimmed)) {
      return /^\d+(?:\.\d+)?$/.test(trimmed) ? `${trimmed}px` : trimmed;
    }
  }
  return '320px';
}

/**
 * 1:1 Resolve `<rc-virtual-scroll-viewport>` O(1) virtualized list container.
 *
 * @template T
 * @param {{
 *   items?: ReadonlyArray<T> | { value: ReadonlyArray<T>, peek: () => ReadonlyArray<T> },
 *   itemHeight: number,
 *   height?: number | string,
 *   overscan?: number,
 *   itemKey?: (item: T, index: number) => string | number,
 *   renderItem: (item: T, index: number) => any,
 *   emptyText?: any,
 *   role?: string,
 *   ariaLabel?: string,
 *   onRangeChange?: (range: { startIndex: number, endIndex: number, total: number }) => void,
 *   onScroll?: (event: any) => void,
 *   class?: string,
 *   className?: string,
 *   [key: string]: any
 * }} [props]
 */
export function RcVirtualScroll(props = /** @type {any} */ ({})) {
  const {
    items = [],
    itemHeight = 36,
    height = 320,
    overscan = 5,
    itemKey,
    renderItem,
    emptyText,
    role = 'list',
    ariaLabel,
    onRangeChange,
    onScroll,
    class: cls,
    className,
    ...rest
  } = props;

  const scrollRef = useRef(/** @type {any} */ (null));
  const lastRangeRef = useRef({ startIndex: -1, endIndex: -1, total: -1 });

  const resolvedItems = Array.isArray(unwrap(items)) ? unwrap(items) : [];
  const total = resolvedItems.length;
  const rowH = Math.max(1, Number(itemHeight) || 36);
  const safeOverscan = Math.max(0, Math.trunc(Number(overscan) || 0));
  const fallbackHeight = parseNumericHeight(height);
  const heightCss = toCssHeight(height);

  const [scrollTop, setScrollTop] = useState(0);
  const [measuredHeight, setMeasuredHeight] = useState(0);

  // Measure actual container height when mounted & observe resizes
  useEffect(() => {
    const el = scrollRef.current;
    if (!el || typeof window === 'undefined') return;
    const syncHeight = () => {
      const ch = Number(el.clientHeight) || 0;
      if (ch > 0) setMeasuredHeight(ch);
    };
    syncHeight();

    if (typeof globalThis.ResizeObserver === 'function') {
      const ro = new globalThis.ResizeObserver(syncHeight);
      ro.observe(el);
      return () => {
        if (typeof ro.disconnect === 'function') ro.disconnect();
      };
    }
    if (typeof window.addEventListener === 'function') {
      window.addEventListener('resize', syncHeight);
      return () => {
        if (typeof window.removeEventListener === 'function') {
          window.removeEventListener('resize', syncHeight);
        }
      };
    }
  }, []);

  const viewportH = measuredHeight > 0 ? measuredHeight : fallbackHeight;
  const totalHeight = total * rowH;
  const maxScrollTop = Math.max(0, totalHeight - viewportH);
  const effectiveScrollTop = Math.min(Math.max(0, scrollTop), maxScrollTop);
  const visibleCount = Math.max(1, Math.ceil(viewportH / rowH));
  const rawStart = Math.floor(effectiveScrollTop / rowH);
  const startIndex = total === 0 ? 0 : Math.max(0, Math.min(total - 1, rawStart - safeOverscan));
  const endIndex = total === 0 ? 0 : Math.min(total, rawStart + visibleCount + safeOverscan);
  const startOffset = startIndex * rowH;

  // Keep scrollTop state & DOM scroll position in sync when list shrinks below previous scroll offset
  useEffect(() => {
    if (scrollTop > maxScrollTop) {
      setScrollTop(maxScrollTop);
      if (scrollRef.current) {
        scrollRef.current.scrollTop = maxScrollTop;
      }
    }
  }, [scrollTop, maxScrollTop]);

  // Notify range change only when range tuple changes
  useEffect(() => {
    const prev = lastRangeRef.current;
    if (prev.startIndex !== startIndex || prev.endIndex !== endIndex || prev.total !== total) {
      lastRangeRef.current = { startIndex, endIndex, total };
      if (typeof onRangeChange === 'function') {
        onRangeChange({ startIndex, endIndex, total });
      }
    }
  }, [startIndex, endIndex, total]);

  /** @param {any} e */
  function handleScroll(e) {
    const el = e?.currentTarget || e?.target || scrollRef.current;
    const nextTop = Math.max(0, Number(el?.scrollTop) || 0);
    setScrollTop(nextTop);
    if (typeof onScroll === 'function') onScroll(e);
  }

  /** @type {any[]} */
  const renderedWindow = [];
  if (typeof renderItem === 'function') {
    for (let i = startIndex; i < endIndex; i++) {
      const item = resolvedItems[i];
      const key = typeof itemKey === 'function' ? itemKey(item, i) : i;
      renderedWindow.push(
        h(
          'div',
          {
            key: String(key),
            role: role === 'list' ? 'listitem' : undefined,
            style: { height: `${rowH}px`, boxSizing: 'border-box' },
          },
          renderItem(item, i),
        ),
      );
    }
  }

  return h(
    'rc-virtual-scroll-viewport',
    {
      ...rest,
      class: cx('rc-virtual-scroll-viewport', cls, className),
    },
    h(
      'div',
      {
        ref: scrollRef,
        class: 'rc-virtual-scroll-inner',
        style: { height: heightCss },
        role,
        'aria-label': ariaLabel,
        onScroll: handleScroll,
      },
      total === 0 && emptyText !== undefined && emptyText !== null
        ? h('div', { class: 'rc-select-no-options' }, emptyText)
        : h(
            'div',
            {
              class: 'rc-virtual-scroll-spacer',
              style: { height: `${totalHeight}px` },
            },
            h(
              'div',
              {
                class: 'rc-virtual-scroll-content',
                style: { transform: `translateY(${startOffset}px)` },
              },
              ...renderedWindow,
            ),
          ),
    ),
  );
}
