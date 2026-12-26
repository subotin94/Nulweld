// @ts-check
/**
 * @nulweld/ui — RcPaginator & buildPages (`<rc-paginator>`).
 * Zero external dependencies; browser-safe.
 */

import { h } from '../../core/index.js';
import { cx, unwrap, renderInlineIcon } from './shared.js';
import { RcSelect } from './select.js';

/**
 * Exact Resolve paginator page-number token builder (1-based numbers + `'...'` ellipsis).
 *
 * @param {number} currentIndex Zero-based current page index
 * @param {number} pageCount Total number of pages
 * @param {number} max Maximum page-number buttons (odd and >= 5)
 * @returns {Array<number | '...'>}
 */
export function buildPages(currentIndex, pageCount, max = 7) {
  if (pageCount <= 1) return pageCount === 1 ? [1] : [];
  const m = Math.max(5, max % 2 === 0 ? max + 1 : max);
  if (pageCount <= m) {
    return Array.from({ length: pageCount }, (_, i) => i + 1);
  }

  const current = currentIndex + 1;
  const sideSlots = Math.floor((m - 5) / 2);

  let winStart = current - sideSlots;
  let winEnd = current + sideSlots;

  if (winStart <= 2) {
    winEnd += 2 - winStart + 1;
    winStart = 2;
  }
  if (winEnd >= pageCount - 1) {
    winStart -= winEnd - (pageCount - 2);
    winEnd = pageCount - 1;
  }

  winStart = Math.max(2, winStart);
  winEnd = Math.min(pageCount - 1, winEnd);

  /** @type {Array<number | '...'>} */
  const pages = [1];
  if (winStart > 2) pages.push('...');
  for (let p = winStart; p <= winEnd; p++) pages.push(p);
  if (winEnd < pageCount - 1) pages.push('...');
  pages.push(pageCount);
  return pages;
}

/**
 * 1:1 Resolve `<rc-paginator>` with page-size selector, range label, ellipsis tokens,
 * and first/prev/next/last buttons styled with `[rcButton]`.
 *
 * @param {{
 *   length?: number,
 *   pageSize?: number,
 *   pageIndex?: number,
 *   pageSizeOptions?: number[],
 *   showFirstLast?: boolean,
 *   maxPageButtons?: number,
 *   navigationAriaLabel?: string,
 *   rowsPerPageLabel?: string,
 *   rowsPerPageAriaLabel?: string,
 *   firstPageAriaLabel?: string,
 *   previousPageAriaLabel?: string,
 *   nextPageAriaLabel?: string,
 *   lastPageAriaLabel?: string,
 *   pageAriaLabelFn?: (page: number) => string,
 *   rangeLabelFn?: (start: number, end: number, length: number) => string,
 *   onPageChange?: (event: { pageIndex: number, previousPageIndex: number, pageSize: number, length: number }) => void,
 *   class?: string,
 *   className?: string,
 *   [key: string]: any
 * }} [props]
 */
export function RcPaginator(props = {}) {
  const {
    length = 0,
    pageSize = 10,
    pageIndex = 0,
    pageSizeOptions = [],
    showFirstLast = true,
    maxPageButtons = 7,
    navigationAriaLabel = 'Pagination',
    rowsPerPageLabel = 'Rows per page:',
    rowsPerPageAriaLabel = 'Rows per page',
    firstPageAriaLabel = 'First page',
    previousPageAriaLabel = 'Previous page',
    nextPageAriaLabel = 'Next page',
    lastPageAriaLabel = 'Last page',
    pageAriaLabelFn = (p) => `Page ${p}`,
    rangeLabelFn = (start, end, total) => `${start} \u2013 ${end} of ${total}`,
    onPageChange,
    class: cls,
    className,
    ...rest
  } = props;

  const total = Math.max(0, Number(unwrap(length)) || 0);
  const size = Math.max(1, Number(unwrap(pageSize)) || 10);
  const pageCount = Math.max(1, Math.ceil(total / size));
  const index = Math.max(0, Math.min(pageCount - 1, Number(unwrap(pageIndex)) || 0));

  const isFirstPage = index === 0;
  const isLastPage = index >= pageCount - 1;
  const rangeLabel =
    total === 0
      ? rangeLabelFn(0, 0, 0)
      : rangeLabelFn(index * size + 1, Math.min((index + 1) * size, total), total);

  const pages = buildPages(index, pageCount, maxPageButtons);

  /**
   * @param {number} nextIndex
   * @param {number} nextSize
   */
  function emitPage(nextIndex, nextSize) {
    if (typeof onPageChange === 'function') {
      onPageChange({
        pageIndex: nextIndex,
        previousPageIndex: index,
        pageSize: nextSize,
        length: total,
      });
    }
  }

  /** @param {any} val */
  function handleSizeChange(val) {
    const newSize = Math.max(1, Number(val) || size);
    const firstItemIndex = index * size;
    const nextIndex = Math.floor(firstItemIndex / newSize);
    emitPage(nextIndex, newSize);
  }

  const sizeOpts = Array.isArray(pageSizeOptions) ? pageSizeOptions : [];

  return h(
    'rc-paginator',
    null,
    h(
      'div',
      {
        ...rest,
        role: 'navigation',
        'aria-label': navigationAriaLabel,
        class: cx('rc-paginator', cls, className),
      },
      sizeOpts.length > 0
        ? h(
            'div',
            { class: 'rc-paginator-size' },
            h('span', { class: 'rc-paginator-size-label' }, rowsPerPageLabel),
            h(RcSelect, {
              size: 'sm',
              value: size,
              options: sizeOpts.map((opt) => ({ value: opt, label: String(opt) })),
              'aria-label': rowsPerPageAriaLabel,
              onChange: handleSizeChange,
            }),
          )
        : null,
      h('span', { class: 'rc-paginator-range', 'aria-live': 'polite', 'aria-atomic': 'true' }, rangeLabel),
      h(
        'div',
        { class: 'rc-paginator-nav' },
        showFirstLast
          ? h(
              'button',
              {
                rcButton: '',
                type: 'button',
                class: 'rc-button rc-button-ghost rc-button-primary rc-button-sm rc-button-icon-only',
                disabled: isFirstPage,
                'aria-label': firstPageAriaLabel,
                onClick: () => !isFirstPage && emitPage(0, size),
              },
              renderInlineIcon('arrowhead-left'),
            )
          : null,
        h(
          'button',
          {
            rcButton: '',
            type: 'button',
            class: 'rc-button rc-button-ghost rc-button-primary rc-button-sm rc-button-icon-only',
            disabled: isFirstPage,
            'aria-label': previousPageAriaLabel,
            onClick: () => !isFirstPage && emitPage(index - 1, size),
          },
          renderInlineIcon('chevron-left'),
        ),
        ...pages.map((p, i) =>
          p === '...'
            ? h('span', { key: `ellipsis-${i}`, class: 'rc-paginator-ellipsis', 'aria-hidden': 'true' }, '\u2026')
            : h(
                'button',
                {
                  key: `page-${p}`,
                  rcButton: '',
                  type: 'button',
                  class: cx(
                    'rc-button',
                    p - 1 === index ? 'rc-button-filled' : 'rc-button-ghost',
                    'rc-button-primary',
                    'rc-button-sm',
                  ),
                  'aria-label': pageAriaLabelFn(p),
                  'aria-current': p - 1 === index ? 'page' : undefined,
                  onClick: () => p - 1 !== index && emitPage(p - 1, size),
                },
                String(p),
              ),
        ),
        h(
          'button',
          {
            rcButton: '',
            type: 'button',
            class: 'rc-button rc-button-ghost rc-button-primary rc-button-sm rc-button-icon-only',
            disabled: isLastPage,
            'aria-label': nextPageAriaLabel,
            onClick: () => !isLastPage && emitPage(index + 1, size),
          },
          renderInlineIcon('chevron-right'),
        ),
        showFirstLast
          ? h(
              'button',
              {
                rcButton: '',
                type: 'button',
                class: 'rc-button rc-button-ghost rc-button-primary rc-button-sm rc-button-icon-only',
                disabled: isLastPage,
                'aria-label': lastPageAriaLabel,
                onClick: () => !isLastPage && emitPage(pageCount - 1, size),
              },
              renderInlineIcon('arrowhead-right'),
            )
          : null,
      ),
    ),
  );
}
