// @ts-check
/**
 * @nulweld/ui — RcInfiniteScroll (`<rc-infinite-scroll>`).
 * 1:1 Resolve Components sentinel-based infinite scroll with IntersectionObserver,
 * automatic scroll fallback, async re-entrancy guard, and SSR safety.
 * Zero external dependencies; browser-safe.
 */

import { h, useEffect, useRef } from '../../core/index.js';
import { cx, unwrap, toChildren, sanitizeCssLength } from './shared.js';
import { RcSpinner } from './spinner.js';

/**
 * Convert numeric or safe CSS length string into a style value.
 * @param {number | string | undefined} val
 * @returns {string | undefined}
 */
function toCssLength(val) {
  return sanitizeCssLength(val, { allowZero: true });
}

/**
 * 1:1 Resolve `<rc-infinite-scroll>` progressive content loader.
 *
 * @param {{
 *   hasMore: boolean | { value: boolean, peek: () => boolean },
 *   loading?: boolean | { value: boolean, peek: () => boolean },
 *   disabled?: boolean | { value: boolean, peek: () => boolean },
 *   onLoadMore: () => void | Promise<void>,
 *   threshold?: number,
 *   scrollable?: boolean,
 *   height?: number | string,
 *   maxHeight?: number | string,
 *   loadingText?: any,
 *   endText?: any,
 *   showEnd?: boolean,
 *   loader?: any,
 *   endContent?: any,
 *   children?: any,
 *   style?: any,
 *   class?: string,
 *   className?: string,
 *   [key: string]: any
 * }} [props]
 */
export function RcInfiniteScroll(props = {}) {
  const {
    hasMore = false,
    loading = false,
    disabled = false,
    onLoadMore,
    threshold = 120,
    scrollable = false,
    height,
    maxHeight,
    loadingText = 'Loading more...',
    endText = 'No more items',
    showEnd = true,
    loader,
    endContent,
    children,
    style,
    class: cls,
    className,
    ...rest
  } = props;

  const hostRef = useRef(/** @type {any} */ (null));
  const sentinelRef = useRef(/** @type {any} */ (null));
  const pendingRef = useRef(false);
  const recheckRef = useRef(/** @type {(() => void) | null} */ (null));

  const hasMoreVal = Boolean(unwrap(hasMore));
  const isLoading = Boolean(unwrap(loading));
  const isDisabled = Boolean(unwrap(disabled));
  const safeThreshold = Math.max(0, Number(threshold) || 0);

  const stateRef = useRef({
    hasMore: hasMoreVal,
    loading: isLoading,
    disabled: isDisabled,
    onLoadMore,
    threshold: safeThreshold,
    scrollable: Boolean(scrollable),
  });
  stateRef.current = {
    hasMore: hasMoreVal,
    loading: isLoading,
    disabled: isDisabled,
    onLoadMore,
    threshold: safeThreshold,
    scrollable: Boolean(scrollable),
  };

  function triggerLoadMore() {
    const cur = stateRef.current;
    if (!cur.hasMore || cur.loading || cur.disabled || pendingRef.current) return;
    if (typeof cur.onLoadMore !== 'function') return;

    pendingRef.current = true;
    const clearPending = () => {
      pendingRef.current = false;
      if (typeof recheckRef.current === 'function') {
        recheckRef.current();
      }
    };
    try {
      const result = cur.onLoadMore();
      if (result && typeof result.then === 'function') {
        result.then(clearPending, clearPending);
      } else {
        Promise.resolve().then(clearPending);
      }
    } catch (err) {
      pendingRef.current = false;
      throw err;
    }
  }

  useEffect(() => {
    if (typeof window === 'undefined' || !hasMoreVal || isDisabled) return;
    const sentinel = sentinelRef.current;
    const host = hostRef.current;
    if (!sentinel) return;

    if (typeof globalThis.IntersectionObserver === 'function') {
      let disposed = false;
      let isSentinelIntersecting = false;
      const observer = new globalThis.IntersectionObserver(
        (entries) => {
          if (entries && entries.length > 0) {
            isSentinelIntersecting = entries.some((entry) => entry && entry.isIntersecting);
            if (isSentinelIntersecting) {
              triggerLoadMore();
            }
          }
        },
        {
          root: scrollable ? host : null,
          rootMargin: `0px 0px ${safeThreshold}px 0px`,
        },
      );
      observer.observe(sentinel);
      recheckRef.current = () => {
        if (disposed || !isSentinelIntersecting) return;
        const cur = stateRef.current;
        if (!cur.hasMore || cur.loading || cur.disabled || pendingRef.current) return;
        if (typeof observer.unobserve === 'function' && typeof observer.observe === 'function') {
          observer.unobserve(sentinel);
          observer.observe(sentinel);
        }
      };
      return () => {
        disposed = true;
        recheckRef.current = null;
        if (typeof observer.disconnect === 'function') observer.disconnect();
      };
    }

    // Fallback when IntersectionObserver is unavailable
    const checkScroll = () => {
      const cur = stateRef.current;
      if (cur.scrollable && host) {
        const scrollH = Number(host.scrollHeight) || 0;
        const scrollT = Number(host.scrollTop) || 0;
        const clientH = Number(host.clientHeight) || 0;
        if (scrollH > 0 && scrollH - scrollT - clientH <= cur.threshold) {
          triggerLoadMore();
        }
      } else if (typeof sentinel.getBoundingClientRect === 'function') {
        const rect = sentinel.getBoundingClientRect();
        const vh = (typeof window !== 'undefined' && window.innerHeight) || 800;
        if (rect && rect.top <= vh + cur.threshold) {
          triggerLoadMore();
        }
      }
    };

    recheckRef.current = checkScroll;
    const target = scrollable ? host : window;
    if (target && typeof target.addEventListener === 'function') {
      target.addEventListener('scroll', checkScroll, { passive: true });
      return () => {
        recheckRef.current = null;
        if (typeof target.removeEventListener === 'function') {
          target.removeEventListener('scroll', checkScroll);
        }
      };
    }
    return () => {
      recheckRef.current = null;
    };
  }, [hasMoreVal, isDisabled, scrollable, safeThreshold]);

  const heightCss = toCssLength(height);
  const maxHeightCss = toCssLength(maxHeight);
  let mergedStyle;
  if (typeof style === 'string') {
    const trimmed = style.trim().replace(/;+$/, '');
    const parts = [];
    if (trimmed) parts.push(trimmed);
    if (heightCss) parts.push(`height:${heightCss}`);
    if (maxHeightCss) parts.push(`max-height:${maxHeightCss}`);
    mergedStyle = parts.length > 0 ? parts.join(';') : undefined;
  } else if (heightCss || maxHeightCss || (typeof style === 'object' && style !== null)) {
    mergedStyle = {
      ...(typeof style === 'object' && style !== null ? style : {}),
      ...(heightCss ? { height: heightCss } : {}),
      ...(maxHeightCss ? { maxHeight: maxHeightCss } : {}),
    };
  }

  return h(
    'rc-infinite-scroll',
    {
      ...rest,
      ref: hostRef,
      class: cx('rc-infinite-scroll', scrollable && 'rc-infinite-scroll-scrollable', cls, className),
      style: mergedStyle,
    },
    ...toChildren(children),
    h('div', { ref: sentinelRef, class: 'rc-infinite-scroll-sentinel', 'aria-hidden': 'true' }),
    isLoading
      ? h(
          'div',
          { class: 'rc-infinite-scroll-loader', role: 'status', 'aria-live': 'polite' },
          loader !== undefined
            ? loader
            : h(RcSpinner, { size: 'sm', status: 'primary', message: loadingText }),
        )
      : null,
    !hasMoreVal && !isLoading && showEnd
      ? h(
          'div',
          { class: 'rc-infinite-scroll-end', role: 'status' },
          endContent !== undefined
            ? endContent
            : h('span', { class: 'rc-infinite-scroll-end-text' }, endText),
        )
      : null,
  );
}
