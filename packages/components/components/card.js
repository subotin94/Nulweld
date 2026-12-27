// @ts-check
/**
 * `<nc-card>` — Nulweld Components card container.
 */

import { h } from '../../core/index.js';
import { cx, toChildren } from './shared.js';

/**
 * `<nc-card>` — Nulweld Components card container with optional header/footer slots.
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
export function NcCard(props = {}) {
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
    'nc-card',
    {
      ...rest,
      'data-status': status || undefined,
    },
    h(
      'div',
      {
        class: cx(
          'nc-card',
          padding && 'nc-card-padded',
          shadow && 'nc-card-shadow',
          bordered && 'nc-card-bordered',
          size && `nc-card-${size}`,
          status && `nc-card-status-${status}`,
          cls,
          className,
        ),
      },
      hasHeader
        ? h(
            'div',
            { class: 'nc-card-header' },
            h(
              'div',
              { class: 'nc-card-header-text' },
              title ? h('h3', { 'nc-card-title': '', class: 'nc-card-title' }, title) : null,
              subtitle ? h('p', { class: 'nc-card-subtitle' }, subtitle) : null,
            ),
            headerActions ? h('div', { class: 'nc-card-header-actions' }, headerActions) : null,
          )
        : null,
      h('div', { class: 'nc-card-body' }, ...toChildren(children)),
      footer ? h('div', { class: 'nc-card-footer' }, footer) : null,
    ),
  );
}
