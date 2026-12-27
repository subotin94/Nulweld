// @ts-check
/**
 * @nulweld/components — NcInfiniteScroll (`<nc-infinite-scroll>`).
 * Nulweld Components sentinel-based infinite scroll with IntersectionObserver,
 * automatic scroll fallback, async re-entrancy guard, and SSR safety.
 * Zero external dependencies; browser-safe.
 */

import { h, Component, computed, effect } from '../../core/index.js';
import { cx, unwrap, toChildren, sanitizeCssLength } from './shared.js';
import { NcSpinner } from './spinner.js';

/**
 * Convert numeric or safe CSS length string into a style value.
 * @param {number | string | undefined} val
 * @returns {string | undefined}
 */
function toCssLength(val) {
  return sanitizeCssLength(val, { allowZero: true });
}

/**
 * Nulweld `<nc-infinite-scroll>` progressive content loader.
 *
 * @param {{
 *   hasMore: boolean | { value: boolean, peek: () => boolean },
 *   loading?: boolean | { value: boolean, peek: () => boolean },
 *   disabled?: boolean | { value: boolean, peek: () => boolean },
 *   onLoadMore: () => void | Promise<void>,
 *   onError?: (error: unknown) => void,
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
export class NcInfiniteScroll extends Component {
  /** @type {{ current: any }} */
  hostRef = { current: null };
  /** @type {{ current: any }} */
  sentinelRef = { current: null };
  pending = false;
  _lastLoadFailed = false;
  /** @type {(() => void) | null} */
  recheck = null;
  loadingSignal = computed(() => Boolean(unwrap((this.props || {}).loading ?? false)));
  observerConfigKey = computed(() => {
    const props = this.props || {};
    const hasMoreVal = Boolean(unwrap(props.hasMore ?? false));
    const isDisabled = Boolean(unwrap(props.disabled ?? false));
    const scrollable = Boolean(props.scrollable ?? false);
    const safeThreshold = Math.max(0, Number(props.threshold ?? 120) || 0);
    return hasMoreVal && !isDisabled ? `${scrollable ? 1 : 0}:${safeThreshold}` : '';
  });

  _readState() {
    const props = this.props || {};
    return {
      hasMore: Boolean(unwrap(props.hasMore ?? false)),
      loading: Boolean(unwrap(props.loading ?? false)),
      disabled: Boolean(unwrap(props.disabled ?? false)),
      onLoadMore: props.onLoadMore,
      threshold: Math.max(0, Number(props.threshold ?? 120) || 0),
      scrollable: Boolean(props.scrollable ?? false),
    };
  }

  triggerLoadMore() {
    const cur = this._readState();
    if (!cur.hasMore || cur.loading || cur.disabled || this.pending) return;
    if (typeof cur.onLoadMore !== 'function') return;

    this.pending = true;
    this._lastLoadFailed = false;
    const onFulfilled = () => {
      this.pending = false;
      if (typeof this.recheck === 'function') {
        this.recheck();
      }
    };
    /** @param {unknown} err */
    const onRejected = (err) => {
      this._lastLoadFailed = true;
      this.pending = false;
      const onError = (this.props || {}).onError;
      if (typeof onError === 'function') {
        onError(err);
      }
    };
    try {
      const result = cur.onLoadMore();
      if (result && typeof result.then === 'function') {
        result.then(onFulfilled, onRejected);
      } else {
        Promise.resolve().then(onFulfilled);
      }
    } catch (err) {
      this._lastLoadFailed = true;
      this.pending = false;
      const onError = (this.props || {}).onError;
      if (typeof onError === 'function') {
        onError(err);
      } else {
        throw err;
      }
    }
  }

  afterViewInit() {
    const disposeObserver = effect(() => {
      const configKey = this.observerConfigKey.value;
      if (typeof window === 'undefined' || !configKey) return;
      const [scrollFlag, thresholdStr] = configKey.split(':');
      const scrollable = scrollFlag === '1';
      const safeThreshold = Number(thresholdStr) || 0;
      const sentinel = this.sentinelRef.current;
      const host = this.hostRef.current;
      if (!sentinel) return;

      if (typeof globalThis.IntersectionObserver === 'function') {
        let disposed = false;
        let isSentinelIntersecting = false;
        const observer = new globalThis.IntersectionObserver(
          (entries) => {
            if (entries && entries.length > 0) {
              isSentinelIntersecting = entries.some((entry) => entry && entry.isIntersecting);
              if (isSentinelIntersecting) {
                this.triggerLoadMore();
              }
            }
          },
          {
            root: scrollable ? host : null,
            rootMargin: `0px 0px ${safeThreshold}px 0px`,
          },
        );
        observer.observe(sentinel);
        this.recheck = () => {
          if (disposed || !isSentinelIntersecting) return;
          const cur = this._readState();
          if (!cur.hasMore || cur.loading || cur.disabled || this.pending) return;
          if (typeof observer.unobserve === 'function' && typeof observer.observe === 'function') {
            observer.unobserve(sentinel);
            observer.observe(sentinel);
          }
        };
        return () => {
          disposed = true;
          this.recheck = null;
          if (typeof observer.disconnect === 'function') observer.disconnect();
        };
      }

      // Fallback when IntersectionObserver is unavailable
      const checkScroll = () => {
        const cur = this._readState();
        if (cur.scrollable && host) {
          const scrollH = Number(host.scrollHeight) || 0;
          const scrollT = Number(host.scrollTop) || 0;
          const clientH = Number(host.clientHeight) || 0;
          if (scrollH > 0 && scrollH - scrollT - clientH <= cur.threshold) {
            this.triggerLoadMore();
          }
        } else if (typeof sentinel.getBoundingClientRect === 'function') {
          const rect = sentinel.getBoundingClientRect();
          const vh = (typeof window !== 'undefined' && window.innerHeight) || 800;
          if (rect && rect.top <= vh + cur.threshold) {
            this.triggerLoadMore();
          }
        }
      };

      this.recheck = checkScroll;
      const target = scrollable ? host : window;
      if (target && typeof target.addEventListener === 'function') {
        target.addEventListener('scroll', checkScroll, { passive: true });
        return () => {
          this.recheck = null;
          if (typeof target.removeEventListener === 'function') {
            target.removeEventListener('scroll', checkScroll);
          }
        };
      }
      return () => {
        this.recheck = null;
      };
    });

    let prevLoading = this.loadingSignal.peek();
    const disposeLoading = effect(() => {
      const isLoading = this.loadingSignal.value;
      if (prevLoading && !isLoading) {
        if (this._lastLoadFailed) {
          this._lastLoadFailed = false;
        } else if (typeof this.recheck === 'function') {
          this.recheck();
        }
      }
      prevLoading = isLoading;
    });

    return () => {
      disposeLoading();
      disposeObserver();
    };
  }

  render() {
    const {
      hasMore = false,
      loading = false,
      disabled = false,
      onLoadMore,
      onError,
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
    } = this.props || {};

    const hasMoreVal = Boolean(unwrap(hasMore));
    const isLoading = Boolean(unwrap(loading));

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
      'nc-infinite-scroll',
      {
        ...rest,
        ref: this.hostRef,
        class: cx('nc-infinite-scroll', scrollable && 'nc-infinite-scroll-scrollable', cls, className),
        style: mergedStyle,
      },
      ...toChildren(children),
      h('div', { ref: this.sentinelRef, class: 'nc-infinite-scroll-sentinel', 'aria-hidden': 'true' }),
      isLoading
        ? h(
            'div',
            { class: 'nc-infinite-scroll-loader', role: 'status', 'aria-live': 'polite' },
            loader !== undefined
              ? loader
              : h(NcSpinner, { size: 'sm', status: 'primary', message: loadingText }),
          )
        : null,
      !hasMoreVal && !isLoading && showEnd
        ? h(
            'div',
            { class: 'nc-infinite-scroll-end', role: 'status' },
            endContent !== undefined
              ? endContent
              : h('span', { class: 'nc-infinite-scroll-end-text' }, endText),
          )
        : null,
    );
  }
}
