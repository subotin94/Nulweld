// @ts-check
/**
 * @nulweld/components — `NcBreadcrumb` (`<nc-breadcrumb>`).
 * Hierarchical navigation trail with icons, custom separators, overflow collapse, and `aria-current="page"`.
 */

import { h, Component, signal } from '../../core/index.js';
import { cx, unwrap } from './shared.js';
import { NcIcon } from './icon.js';

const UNSAFE_HREF_RE = /^(?:javascript|vbscript|data):/i;

/**
 * Guard against unsafe javascript:/vbscript:/data: links (including control-char obfuscation).
 * @param {any} raw
 * @returns {string | undefined}
 */
function sanitizeHref(raw) {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const normalized = trimmed.replace(/[\u0000-\u0020\u007F]+/g, '');
  if (UNSAFE_HREF_RE.test(normalized)) return undefined;
  return trimmed;
}

/**
 * `<nc-breadcrumb>` — Accessible hierarchical breadcrumb navigation trail.
 *
 * @param {{
 *   items?: Array<{ label: any, href?: string, icon?: string, disabled?: boolean, onClick?: (ev: any) => void }> | { value: any[], peek: () => any[] },
 *   separator?: any,
 *   maxItems?: number,
 *   ariaLabel?: string,
 *   onNavigate?: (item: any, index: number, ev: any) => void,
 *   class?: string,
 *   className?: string,
 *   [key: string]: any
 * }} [props]
 */
export class NcBreadcrumb extends Component {
  expanded = signal(false);

  /** @param {Record<string, { previousValue: unknown, currentValue: unknown }>} changes */
  onChanges(changes) {
    if (changes && (changes.maxItems || changes.items)) {
      this.expanded.value = false;
    }
  }

  render() {
    const {
      items = [],
      separator = '/',
      maxItems,
      ariaLabel = 'Breadcrumb',
      onNavigate,
      class: cls,
      className,
      ...rest
    } = this.props || {};

    const rawItems = unwrap(items);
    const list = Array.isArray(rawItems) ? rawItems.filter(Boolean) : [];
    const cap = typeof maxItems === 'number' && Number.isFinite(maxItems) && maxItems >= 2 ? Math.floor(maxItems) : 0;
    const shouldCollapse = cap > 0 && !this.expanded.value && list.length > cap;

    /** @type {Array<{ type: 'item', item: any, origIdx: number } | { type: 'ellipsis', hiddenCount: number }>} */
    const entries = [];
    if (shouldCollapse) {
      entries.push({ type: 'item', item: list[0], origIdx: 0 });
      const tailCount = Math.max(1, cap - 1);
      const startTail = list.length - tailCount;
      entries.push({ type: 'ellipsis', hiddenCount: startTail - 1 });
      for (let i = startTail; i < list.length; i++) {
        entries.push({ type: 'item', item: list[i], origIdx: i });
      }
    } else {
      for (let i = 0; i < list.length; i++) {
        entries.push({ type: 'item', item: list[i], origIdx: i });
      }
    }

    const renderSeparator = () =>
      h(
        'span',
        { class: 'nc-breadcrumb-separator', 'aria-hidden': 'true' },
        separator === 'chevron' ? h(NcIcon, { name: 'chevron-right', size: '13px' }) : separator,
      );

    return h(
      'nc-breadcrumb',
      { ...rest, class: cx('nc-breadcrumb', cls, className) },
      h(
        'nav',
        { 'aria-label': ariaLabel },
        h(
          'ol',
          { class: 'nc-breadcrumb-list' },
          ...entries.map((entry, idx) => {
            const isLast = idx === entries.length - 1;

            if (entry.type === 'ellipsis') {
              return h(
                'li',
                { key: 'ellipsis', class: 'nc-breadcrumb-item' },
                h(
                  'button',
                  {
                    type: 'button',
                    class: 'nc-breadcrumb-ellipsis',
                    'aria-label': `Show ${entry.hiddenCount} more breadcrumb levels`,
                    onClick: () => {
                      this.expanded.value = true;
                    },
                  },
                  '...',
                ),
                !isLast ? renderSeparator() : null,
              );
            }

            const { item, origIdx } = entry;
            const safeHref = sanitizeHref(item.href);
            const iconNode =
              typeof item.icon === 'string' && item.icon
                ? h(NcIcon, { name: item.icon, size: '14px' })
                : null;

            let node;
            if (isLast) {
              node = h(
                'span',
                { class: 'nc-breadcrumb-current', 'aria-current': 'page' },
                iconNode,
                item.label,
              );
            } else if (item.disabled) {
              node = h(
                'span',
                { class: 'nc-breadcrumb-disabled', 'aria-disabled': 'true' },
                iconNode,
                item.label,
              );
            } else if (safeHref || typeof item.onClick === 'function' || typeof onNavigate === 'function') {
              node = h(
                'a',
                {
                  class: 'nc-breadcrumb-link',
                  href: safeHref || '#',
                  onClick: (/** @type {any} */ ev) => {
                    if (typeof item.onClick === 'function' || typeof onNavigate === 'function' || !safeHref) {
                      if (typeof ev?.preventDefault === 'function') ev.preventDefault();
                    }
                    if (typeof item.onClick === 'function') item.onClick(ev);
                    if (typeof onNavigate === 'function') onNavigate(item, origIdx, ev);
                  },
                },
                iconNode,
                item.label,
              );
            } else {
              node = h('span', { class: 'nc-breadcrumb-link' }, iconNode, item.label);
            }

            return h(
              'li',
              { key: item.id ?? `${origIdx}-${String(item.label ?? '')}`, class: 'nc-breadcrumb-item' },
              node,
              !isLast ? renderSeparator() : null,
            );
          }),
        ),
      ),
    );
  }
}
