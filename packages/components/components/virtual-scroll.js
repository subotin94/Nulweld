// @ts-check
/**
 * @nulweld/components — NcVirtualScroll (`<nc-virtual-scroll-viewport>`).
 * Nulweld Components O(1) fixed-height virtualized list with overscan,
 * resize responsiveness, range change notifications, and deterministic SSR.
 * Zero external dependencies; browser-safe.
 */

import { h, Component, signal } from '../../core/index.js';
import { cx, unwrap, sanitizeCssLength } from './shared.js';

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
  return sanitizeCssLength(val, { allowZero: false }) ?? '320px';
}

/**
 * Nulweld `<nc-virtual-scroll-viewport>` O(1) virtualized list container.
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
export class NcVirtualScroll extends Component {
  /** @type {{ current: any }} */
  scrollRef = { current: null };
  lastRange = { startIndex: -1, endIndex: -1, total: -1 };
  scrollTop = signal(0);
  measuredHeight = signal(0);
  _lastMaxScrollTop = 0;
  _lastComputedRange = { startIndex: 0, endIndex: 0, total: 0 };

  _syncPostCommit() {
    const curScroll = this.scrollTop.peek();
    if (curScroll > this._lastMaxScrollTop) {
      this.scrollTop.value = this._lastMaxScrollTop;
      if (this.scrollRef.current) {
        this.scrollRef.current.scrollTop = this._lastMaxScrollTop;
      }
    }
    const { startIndex, endIndex, total } = this._lastComputedRange;
    const prev = this.lastRange;
    if (prev.startIndex !== startIndex || prev.endIndex !== endIndex || prev.total !== total) {
      this.lastRange = { startIndex, endIndex, total };
      const onRangeChange = (this.props || {}).onRangeChange;
      if (typeof onRangeChange === 'function') {
        onRangeChange({ startIndex, endIndex, total });
      }
    }
  }

  afterViewInit() {
    const el = this.scrollRef.current;
    if (!el || typeof window === 'undefined') return;
    const syncHeight = () => {
      const ch = Number(el.clientHeight) || 0;
      if (ch > 0) this.measuredHeight.value = ch;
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
  }

  afterViewChecked() {
    this._syncPostCommit();
  }

  render() {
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
    } = this.props || /** @type {any} */ ({});

    const resolvedItems = Array.isArray(unwrap(items)) ? unwrap(items) : [];
    const total = resolvedItems.length;
    const rawH = Number(itemHeight);
    const rowH = Number.isFinite(rawH) && rawH > 0 ? Math.max(1, rawH) : 36;
    const safeOverscan = Math.max(0, Math.trunc(Number(overscan) || 0));
    const fallbackHeight = parseNumericHeight(height);
    const heightCss = toCssHeight(height);

    const scrollTop = this.scrollTop.value;
    const measuredHeight = this.measuredHeight.value;

    const viewportH = measuredHeight > 0 ? measuredHeight : fallbackHeight;
    const totalHeight = total * rowH;
    const maxScrollTop = Math.max(0, totalHeight - viewportH);
    const effectiveScrollTop = Math.min(Math.max(0, scrollTop), maxScrollTop);
    const rawStart = Math.floor(effectiveScrollTop / rowH);
    const rawEnd = Math.ceil((effectiveScrollTop + viewportH) / rowH);
    const startIndex = total === 0 ? 0 : Math.max(0, Math.min(total - 1, rawStart - safeOverscan));
    const endIndex = total === 0 ? 0 : Math.min(total, rawEnd + safeOverscan);
    const startOffset = startIndex * rowH;

    this._lastMaxScrollTop = maxScrollTop;
    this._lastComputedRange = { startIndex, endIndex, total };

    /** @param {any} e */
    const handleScroll = (e) => {
      const el = e?.currentTarget || e?.target || this.scrollRef.current;
      const nextTop = Math.max(0, Number(el?.scrollTop) || 0);
      this.scrollTop.value = nextTop;
      if (typeof onScroll === 'function') onScroll(e);
    };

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
              'aria-setsize': role === 'list' ? total : undefined,
              'aria-posinset': role === 'list' ? i + 1 : undefined,
              style: { height: `${rowH}px`, boxSizing: 'border-box' },
            },
            renderItem(item, i),
          ),
        );
      }
    }

    return h(
      'nc-virtual-scroll-viewport',
      {
        ...rest,
        class: cx('nc-virtual-scroll-viewport', cls, className),
      },
      h(
        'div',
        {
          ref: this.scrollRef,
          class: 'nc-virtual-scroll-inner',
          style: { height: heightCss },
          role,
          'aria-label': ariaLabel,
          onScroll: handleScroll,
        },
        total === 0 && emptyText !== undefined && emptyText !== null
          ? h('div', { class: 'nc-select-no-options' }, emptyText)
          : h(
              'div',
              {
                class: 'nc-virtual-scroll-spacer',
                role: 'none',
                style: { height: `${totalHeight}px` },
              },
              h(
                'div',
                {
                  class: 'nc-virtual-scroll-content',
                  role: 'none',
                  style: { transform: `translateY(${startOffset}px)` },
                },
                ...renderedWindow,
              ),
            ),
      ),
    );
  }
}
