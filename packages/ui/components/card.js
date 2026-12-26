// @ts-check
/**
 * `<rc-card>` — 1:1 Resolve Components card container.
 */

import { h } from '../../core/index.js';
import { cx, toChildren } from './shared.js';

/**
 * `<rc-card>` — 1:1 Resolve Components card container with optional header/footer slots.
 *
 * @param {{
 *   title?: any,
 *   subtitle?: any,
 *   headerActions?: any,
 *   footer?: any,
 *   status?: 'primary' | 'success' | 'warning' | 'danger' | 'info',
 *   padding?: boolean,
 *   shadow?: boolean,
 *   bordered?: boolean,
 *   size?: 'sm' | 'md' | 'lg',
 *   children?: any,
 *   class?: string,
 *   className?: string,
 *   [key: string]: any
 * }} [props]
 */
export function RcCard(props = {}) {
  const {
    title,
    subtitle,
    headerActions,
    footer,
    status,
    padding = true,
    shadow = false,
    bordered = true,
    size,
    children,
    class: cls,
    className,
    ...rest
  } = props;

  const hasHeader = Boolean(title || subtitle || headerActions);

  return h(
    'rc-card',
    {
      ...rest,
      'data-status': status || undefined,
    },
    h(
      'div',
      {
        class: cx(
          'rc-card',
          padding && 'rc-card-padded',
          shadow && 'rc-card-shadow',
          bordered && 'rc-card-bordered',
          size && `rc-card-${size}`,
          status && `rc-card-status-${status}`,
          cls,
          className,
        ),
      },
      hasHeader
        ? h(
            'div',
            { class: 'rc-card-header' },
            h(
              'div',
              { class: 'rc-card-header-text' },
              title ? h('h3', { 'rc-card-title': '', class: 'rc-card-title' }, title) : null,
              subtitle ? h('p', { class: 'rc-card-subtitle' }, subtitle) : null,
            ),
            headerActions ? h('div', { class: 'rc-card-header-actions' }, headerActions) : null,
          )
        : null,
      h('div', { class: 'rc-card-body' }, ...toChildren(children)),
      footer ? h('div', { class: 'rc-card-footer' }, footer) : null,
    ),
  );
}
