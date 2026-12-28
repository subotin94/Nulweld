// @ts-check
/**
 * @nulweld/components — NcPaginator & buildPages (`<nc-paginator>`).
 * Zero external dependencies; browser-safe.
 */

import { h } from '../../core/index.js';
import { cx, unwrap, renderInlineIcon } from './shared.js';
import { NcSelect } from './select.js';

/**
 * Exact Resolve paginator page-number token builder (1-based numbers + `'...'` ellipsis).
 *
 * @param {number} currentIndex Zero-based current page index
 * @param {number} pageCount Total number of pages
 * @param {number} max Maximum page-number buttons (odd and >= 5)
 * @returns {Array<number | '...'>}
 */
export function buildPages(currentIndex, pageCount, max = 7) {
  const parsedCount = Number(pageCount);
  const safePageCount = Number.isFinite(parsedCount) ? Math.max(0, Math.floor(parsedCount)) : 0;
  if (safePageCount <= 1) return safePageCount === 1 ? [1] : [];

  const parsedMax = Number(max);
  const safeMax = Number.isFinite(parsedMax) ? Math.floor(parsedMax) : 7;
  const m = Math.max(5, safeMax % 2 === 0 ? safeMax + 1 : safeMax);
  if (safePageCount <= m) {
    return Array.from({ length: safePageCount }, (_, i) => i + 1);
  }

  const parsedIndex = Number(currentIndex);
  const safeIndex = Number.isFinite(parsedIndex)
    ? Math.max(0, Math.min(safePageCount - 1, Math.floor(parsedIndex)))
    : 0;
  const current = safeIndex + 1;
  const sideSlots = Math.floor((m - 5) / 2);

  let winStart = current - sideSlots;
  let winEnd = current + sideSlots;

  if (winStart <= 2) {
    winEnd += 2 - winStart + 1;
    winStart = 2;
  }
  if (winEnd >= safePageCount - 1) {
    winStart -= winEnd - (safePageCount - 2);
    winEnd = safePageCount - 1;
  }

  winStart = Math.max(2, winStart);
  winEnd = Math.min(safePageCount - 1, winEnd);

  /** @type {Array<number | '...'>} */
  const pages = [1];
  if (winStart > 2) pages.push('...');
  for (let p = winStart; p <= winEnd; p++) pages.push(p);
  if (winEnd < safePageCount - 1) pages.push('...');
  pages.push(safePageCount);
  return pages;
}

/**
 * Nulweld `<nc-paginator>` with page-size selector, range label, ellipsis tokens,
 * and first/prev/next/last buttons styled with `[ncButton]`.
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
export function NcPaginator(props = {}) {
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

  const rawLength = Number(unwrap(length));
  const total = Number.isFinite(rawLength) ? Math.max(0, Math.floor(rawLength)) : 0;
  const rawSize = Number(unwrap(pageSize));
  const size = Number.isFinite(rawSize) && rawSize >= 1 ? Math.floor(rawSize) : 10;
  const pageCount = Math.max(1, Math.ceil(total / size));
  const rawIndex = Number(unwrap(pageIndex));
  const index = Number.isFinite(rawIndex)
    ? Math.max(0, Math.min(pageCount - 1, Math.floor(rawIndex)))
    : 0;

  const isFirstPage = index === 0;
  const isLastPage = index >= pageCount - 1;
  const rangeLabel =
    total === 0
      ? rangeLabelFn(0, 0, 0)
      : rangeLabelFn(index * size + 1, Math.min((index + 1) * size, total), total);

  const pages = buildPages(index, pageCount, unwrap(maxPageButtons));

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
    const rawNewSize = Number(val);
    const newSize = Number.isFinite(rawNewSize) && rawNewSize >= 1 ? Math.floor(rawNewSize) : size;
    const firstItemIndex = index * size;
    const nextIndex = Math.floor(firstItemIndex / newSize);
    emitPage(nextIndex, newSize);
  }

  const sizeOpts = Array.isArray(pageSizeOptions) ? pageSizeOptions : [];

  return h(
    'nc-paginator',
    null,
    h(
      'div',
      {
        ...rest,
        role: 'navigation',
        'aria-label': navigationAriaLabel,
        class: cx('nc-paginator', cls, className),
      },
      sizeOpts.length > 0
        ? h(
            'div',
            { class: 'nc-paginator-size' },
            h('span', { class: 'nc-paginator-size-label' }, rowsPerPageLabel),
            h(NcSelect, {
              size: 'sm',
              value: size,
              options: sizeOpts.map((opt) => ({ value: opt, label: String(opt) })),
              'aria-label': rowsPerPageAriaLabel,
              onChange: handleSizeChange,
            }),
          )
        : null,
      h('span', { class: 'nc-paginator-range', 'aria-live': 'polite', 'aria-atomic': 'true' }, rangeLabel),
      h(
        'div',
        { class: 'nc-paginator-nav' },
        showFirstLast
          ? h(
              'button',
              {
                ncButton: '',
                type: 'button',
                class: 'nc-button nc-button-ghost nc-button-primary nc-button-sm nc-button-icon-only',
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
            ncButton: '',
            type: 'button',
            class: 'nc-button nc-button-ghost nc-button-primary nc-button-sm nc-button-icon-only',
            disabled: isFirstPage,
            'aria-label': previousPageAriaLabel,
            onClick: () => !isFirstPage && emitPage(index - 1, size),
          },
          renderInlineIcon('chevron-left'),
        ),
        ...pages.map((p, i) =>
          p === '...'
            ? h('span', { key: `ellipsis-${i}`, class: 'nc-paginator-ellipsis', 'aria-hidden': 'true' }, '\u2026')
            : h(
                'button',
                {
                  key: `page-${p}`,
                  ncButton: '',
                  type: 'button',
                  class: cx(
                    'nc-button',
                    p - 1 === index ? 'nc-button-filled' : 'nc-button-ghost',
                    'nc-button-primary',
                    'nc-button-sm',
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
            ncButton: '',
            type: 'button',
            class: 'nc-button nc-button-ghost nc-button-primary nc-button-sm nc-button-icon-only',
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
                ncButton: '',
                type: 'button',
                class: 'nc-button nc-button-ghost nc-button-primary nc-button-sm nc-button-icon-only',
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
