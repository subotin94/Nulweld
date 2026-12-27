// @ts-check
/**
 * `<rc-navbar>` & sub-slots (`RcNavbar`, `RcNavbarBrand`, `RcNavbarSpacer`, `RcNavbarActions`, `RcNavbarRow`).
 */

import { h } from '../../core/index.js';
import { cx, toChildren } from './shared.js';

const ALLOWED_BRAND_TAGS = new Set(['a', 'div', 'span']);

/**
 * `<rc-navbar>` — 1:1 Resolve Components top navigation bar.
 * @param {{
 *   color?: 'default' | 'primary',
 *   position?: 'static' | 'sticky' | 'fixed',
 *   children?: any,
 *   class?: string,
 *   className?: string,
 *   [key: string]: any
 * }} [props]
 */
export function RcNavbar(props = {}) {
  const {
    color = 'default',
    position = 'static',
    children,
    class: cls,
    className,
    ...rest
  } = props;

  return h(
    'rc-navbar',
    {
      ...rest,
      class: cx(
        'rc-navbar',
        `rc-navbar-color-${color}`,
        `rc-navbar-position-${position}`,
        cls,
        className,
      ),
    },
    ...toChildren(children),
  );
}

/**
 * `[rcNavbarBrand]` — Brand / logo slot at the start of `<rc-navbar>`.
 * @param {{ as?: string, href?: string, children?: any, class?: string, className?: string, [key: string]: any }} [props]
 */
export function RcNavbarBrand(props = {}) {
  const { as, href, children, class: cls, className, ...rest } = props;
  const tag = as && ALLOWED_BRAND_TAGS.has(as) ? as : href ? 'a' : 'div';
  return h(
    tag,
    {
      ...rest,
      ...(tag === 'a' && href ? { href } : {}),
      rcNavbarBrand: '',
      class: cx('rc-navbar-brand', cls, className),
    },
    ...toChildren(children),
  );
}

/**
 * `<rc-navbar-spacer>` — Flex spacer expanding between brand and trailing actions.
 * @param {{ class?: string, className?: string, [key: string]: any }} [props]
 */
export function RcNavbarSpacer(props = {}) {
  const { class: cls, className, ...rest } = props;
  return h('rc-navbar-spacer', {
    ...rest,
    class: cx('rc-navbar-spacer', cls, className),
  });
}

/**
 * `[rcNavbarActions]` — Trailing actions group inside `<rc-navbar>`.
 * @param {{ children?: any, class?: string, className?: string, [key: string]: any }} [props]
 */
export function RcNavbarActions(props = {}) {
  const { children, class: cls, className, ...rest } = props;
  return h(
    'div',
    {
      ...rest,
      rcNavbarActions: '',
      class: cx('rc-navbar-actions', cls, className),
    },
    ...toChildren(children),
  );
}

/**
 * `<rc-navbar-row>` — Individual row for multi-row `<rc-navbar>` toolbars.
 * @param {{ children?: any, class?: string, className?: string, [key: string]: any }} [props]
 */
export function RcNavbarRow(props = {}) {
  const { children, class: cls, className, ...rest } = props;
  return h(
    'rc-navbar-row',
    {
      ...rest,
      class: cx('rc-navbar-row', cls, className),
    },
    ...toChildren(children),
  );
}
