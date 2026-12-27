// @ts-check
/**
 * @nulweld/ui — RcTable (`<table rcTable class="rc-table">`).
 * Zero external dependencies; browser-safe.
 */

import { h } from '../../core/index.js';
import { cx, unwrap } from './shared.js';

/**
 * 1:1 Resolve `<table rcTable class="rc-table">` with exact `RcSortHeaderComponent`
 * triangle SVGs, custom cell renderers, row click, and empty-state row.
 *
 * @param {{
 *   columns?: Array<{
 *     key: string,
 *     label: any,
 *     sortable?: boolean,
 *     align?: 'left' | 'center' | 'right',
 *     render?: (row: any, index: number) => any
 *   }>,
 *   rows?: any[],
 *   rowKey?: string | ((row: any, index: number) => string | number),
 *   sortKey?: string,
 *   sortDir?: 'asc' | 'desc',
 *   onSort?: (key: string, dir: 'asc' | 'desc') => void,
 *   emptyText?: any,
 *   onRowClick?: (row: any) => void,
 *   class?: string,
 *   className?: string,
 *   [key: string]: any
 * }} [props]
 */
export function RcTable(props = {}) {
  const {
    columns = [],
    rows = [],
    rowKey,
    sortKey,
    sortDir = 'asc',
    onSort,
    emptyText = 'No records found',
    onRowClick,
    class: cls,
    className,
    ...rest
  } = props;

  const resolvedColumns = unwrap(columns) || [];
  const resolvedRows = unwrap(rows) || [];
  const resolvedSortKey = unwrap(sortKey);
  const resolvedSortDir = unwrap(sortDir) || 'asc';

  /** @param {string} key */
  function triggerSort(key) {
    if (typeof onSort !== 'function') return;
    const nextDir = resolvedSortKey === key && resolvedSortDir === 'asc' ? 'desc' : 'asc';
    onSort(key, nextDir);
  }

  return h(
    'div',
    { ...rest, class: cx('rc-table-wrapper', cls, className) },
    h(
      'table',
      { rcTable: '', class: 'rc-table' },
      h(
        'thead',
        null,
        h(
          'tr',
          { class: 'rc-header-row' },
          ...resolvedColumns.map((col) => {
            const isSorted = Boolean(col.sortable && resolvedSortKey === col.key);
            const ariaSort = col.sortable
              ? isSorted
                ? resolvedSortDir === 'desc'
                  ? 'descending'
                  : 'ascending'
                : 'none'
              : undefined;

            const alignClass =
              col.align === 'right'
                ? 'rc-align-right'
                : col.align === 'center'
                  ? 'rc-align-center'
                  : '';

            return h(
              'th',
              {
                key: col.key,
                scope: 'col',
                'aria-sort': ariaSort,
                class: cx(
                  'rc-header-cell',
                  alignClass,
                  col.sortable && 'rc-sort-header',
                  isSorted && 'rc-sort-header-active',
                  isSorted && `rc-sort-header-${resolvedSortDir}`,
                ),
              },
              col.sortable
                ? h(
                    'button',
                    {
                      type: 'button',
                      class: 'rc-sort-header-btn rc-sort-header-inner',
                      onClick: () => triggerSort(col.key),
                    },
                    h('span', { class: 'rc-sort-header-content' }, col.label),
                    h(
                      'span',
                      { class: 'rc-sort-header-arrow', 'aria-hidden': 'true' },
                      isSorted && resolvedSortDir === 'asc'
                        ? h(
                            'svg',
                            { width: '12', height: '12', viewBox: '0 0 12 12', fill: 'currentColor' },
                            h('path', { d: 'M6 2.5 L10 8.5 L2 8.5 Z' }),
                          )
                        : isSorted && resolvedSortDir === 'desc'
                          ? h(
                              'svg',
                              { width: '12', height: '12', viewBox: '0 0 12 12', fill: 'currentColor' },
                              h('path', { d: 'M6 9.5 L10 3.5 L2 3.5 Z' }),
                            )
                          : h(
                              'svg',
                              {
                                width: '12',
                                height: '12',
                                viewBox: '0 0 12 12',
                                fill: 'currentColor',
                                class: 'rc-sort-header-unsorted',
                              },
                              h('path', { d: 'M6 1.5 L9.5 5.5 L2.5 5.5 Z' }),
                              h('path', { d: 'M6 10.5 L9.5 6.5 L2.5 6.5 Z' }),
                            ),
                    ),
                  )
                : col.label,
            );
          }),
        ),
      ),
      h(
        'tbody',
        null,
        resolvedRows.length === 0
          ? h(
              'tr',
              { class: 'rc-table-no-data-row' },
              h('td', { class: 'rc-cell', colspan: Math.max(1, resolvedColumns.length) }, emptyText),
            )
          : resolvedRows.map((row, rowIndex) => {
              const key =
                typeof rowKey === 'function'
                  ? rowKey(row, rowIndex)
                  : typeof rowKey === 'string' &&
                      row &&
                      typeof row === 'object' &&
                      Object.prototype.hasOwnProperty.call(row, rowKey) &&
                      row[rowKey] !== undefined
                    ? row[rowKey]
                    : row &&
                        typeof row === 'object' &&
                        Object.prototype.hasOwnProperty.call(row, 'id') &&
                        row.id !== undefined
                      ? row.id
                      : rowIndex;

              return h(
                'tr',
                {
                  key: String(key),
                  class: cx('rc-row', onRowClick && 'rc-row-clickable'),
                  style: onRowClick ? { cursor: 'pointer' } : undefined,
                  tabindex: onRowClick ? 0 : undefined,
                  onClick: onRowClick
                    ? (/** @type {any} */ e) => {
                        let node = e?.target;
                        while (node && node !== e?.currentTarget) {
                          const tag = typeof node.tagName === 'string' ? node.tagName.toUpperCase() : '';
                          const role = typeof node.getAttribute === 'function' ? node.getAttribute('role') : null;
                          if (
                            tag === 'BUTTON' ||
                            tag === 'A' ||
                            tag === 'INPUT' ||
                            tag === 'SELECT' ||
                            tag === 'TEXTAREA' ||
                            tag === 'LABEL' ||
                            role === 'button' ||
                            role === 'link' ||
                            role === 'checkbox' ||
                            role === 'switch' ||
                            role === 'combobox' ||
                            role === 'option' ||
                            role === 'radio' ||
                            role === 'menuitem' ||
                            role === 'textbox'
                          ) {
                            return;
                          }
                          node = node.parentNode;
                        }
                        onRowClick(row);
                      }
                    : undefined,
                  onKeyDown: onRowClick
                    ? (/** @type {any} */ e) => {
                        if ((e.key === 'Enter' || e.key === ' ') && e.target === e.currentTarget) {
                          e.preventDefault();
                          onRowClick(row);
                        }
                      }
                    : undefined,
                },
                ...resolvedColumns.map((col) => {
                  const alignClass =
                    col.align === 'right'
                      ? 'rc-align-right'
                      : col.align === 'center'
                        ? 'rc-align-center'
                        : '';
                  const cellContent =
                    typeof col.render === 'function'
                      ? col.render(row, rowIndex)
                      : row &&
                          typeof row === 'object' &&
                          Object.prototype.hasOwnProperty.call(row, col.key)
                        ? row[col.key] ?? ''
                        : '';
                  return h(
                    'td',
                    {
                      key: col.key,
                      class: cx('rc-cell', alignClass),
                    },
                    cellContent,
                  );
                }),
              );
            }),
      ),
    ),
  );
}
