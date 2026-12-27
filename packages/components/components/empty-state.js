// @ts-check
/**
 * @nulweld/components — `NcEmptyState` (`<nc-empty-state>`).
 * Structured empty/zero-data placeholder panel with semantic icon badge, heading, description, and CTA slot.
 */

import { h } from '../../core/index.js';
import { cx, unwrap, toRenderableChildren } from './shared.js';
import { NcIcon } from './icon.js';

const STATUSES = new Set(['default', 'primary', 'info', 'success', 'warning', 'danger']);

/**
 * `<nc-empty-state>` — Structured zero-data or search-empty panel.
 *
 * @param {{
 *   icon?: any,
 *   title?: any,
 *   description?: any,
 *   status?: 'default' | 'primary' | 'info' | 'success' | 'warning' | 'danger',
 *   compact?: boolean,
 *   actions?: any,
 *   children?: any,
 *   class?: string,
 *   className?: string,
 *   [key: string]: any
 * }} [props]
 */
export function NcEmptyState(props = {}) {
  const {
    icon = 'search',
    title = 'No results found',
    description,
    status = 'default',
    compact = false,
    actions,
    children,
    class: cls,
    className,
    ...rest
  } = props;

  const resolvedStatus = STATUSES.has(String(unwrap(status))) ? String(unwrap(status)) : 'default';
  const isCompact = Boolean(unwrap(compact));
  const resolvedIcon = unwrap(icon);
  const actionChildren = actions !== undefined ? toRenderableChildren(actions) : toRenderableChildren(children);

  const iconNode =
    resolvedIcon === false || resolvedIcon === null
      ? null
      : typeof resolvedIcon === 'string'
        ? h('div', { class: 'nc-empty-state-icon', 'aria-hidden': 'true' }, h(NcIcon, { name: resolvedIcon, size: '22px' }))
        : h('div', { class: 'nc-empty-state-icon', 'aria-hidden': 'true' }, resolvedIcon);

  return h(
    'nc-empty-state',
    {
      ...rest,
      role: rest.role || 'status',
      class: cx(
        'nc-empty-state',
        resolvedStatus !== 'default' && `nc-empty-state-${resolvedStatus}`,
        isCompact && 'nc-empty-state-compact',
        cls,
        className,
      ),
    },
    iconNode,
    title ? h('h3', { class: 'nc-empty-state-title' }, title) : null,
    description ? h('p', { class: 'nc-empty-state-description' }, description) : null,
    actionChildren.length > 0 ? h('div', { class: 'nc-empty-state-actions' }, ...actionChildren) : null,
  );
}
