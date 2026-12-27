// @ts-check
/**
 * `<nc-navbar>` & sub-slots (`NcNavbar`, `NcNavbarBrand`, `NcNavbarSpacer`, `NcNavbarActions`, `NcNavbarRow`).
 */

import { h } from '../../core/index.js';
import { cx, toChildren } from './shared.js';

const ALLOWED_BRAND_TAGS = new Set(['a', 'div', 'span']);

/**
 * `<nc-navbar>` — Nulweld Components top navigation bar.
 * @param {{
 *   color?: 'default' | 'primary',
 *   position?: 'static' | 'sticky' | 'fixed',
 *   children?: any,
 *   class?: string,
 *   className?: string,
 *   [key: string]: any
 * }} [props]
 */
export function NcNavbar(props = {}) {
  const {
    color = 'default',
    position = 'static',
    children,
    class: cls,
    className,
    ...rest
  } = props;

  return h(
    'nc-navbar',
    {
      ...rest,
      class: cx(
        'nc-navbar',
        `nc-navbar-color-${color}`,
        `nc-navbar-position-${position}`,
        cls,
        className,
      ),
    },
    ...toChildren(children),
  );
}

/**
 * `[ncNavbarBrand]` — Brand / logo slot at the start of `<nc-navbar>`.
 * @param {{ as?: string, href?: string, children?: any, class?: string, className?: string, [key: string]: any }} [props]
 */
export function NcNavbarBrand(props = {}) {
  const { as, href, children, class: cls, className, ...rest } = props;
  const tag = as && ALLOWED_BRAND_TAGS.has(as) ? as : href ? 'a' : 'div';
  return h(
    tag,
    {
      ...rest,
      ...(tag === 'a' && href ? { href } : {}),
      ncNavbarBrand: '',
      class: cx('nc-navbar-brand', cls, className),
    },
    ...toChildren(children),
  );
}

/**
 * `<nc-navbar-spacer>` — Flex spacer expanding between brand and trailing actions.
 * @param {{ class?: string, className?: string, [key: string]: any }} [props]
 */
export function NcNavbarSpacer(props = {}) {
  const { class: cls, className, ...rest } = props;
  return h('nc-navbar-spacer', {
    ...rest,
    class: cx('nc-navbar-spacer', cls, className),
  });
}

/**
 * `[ncNavbarActions]` — Trailing actions group inside `<nc-navbar>`.
 * @param {{ children?: any, class?: string, className?: string, [key: string]: any }} [props]
 */
export function NcNavbarActions(props = {}) {
  const { children, class: cls, className, ...rest } = props;
  return h(
    'div',
    {
      ...rest,
      ncNavbarActions: '',
      class: cx('nc-navbar-actions', cls, className),
    },
    ...toChildren(children),
  );
}

/**
 * `<nc-navbar-row>` — Individual row for multi-row `<nc-navbar>` toolbars.
 * @param {{ children?: any, class?: string, className?: string, [key: string]: any }} [props]
 */
export function NcNavbarRow(props = {}) {
  const { children, class: cls, className, ...rest } = props;
  return h(
    'nc-navbar-row',
    {
      ...rest,
      class: cx('nc-navbar-row', cls, className),
    },
    ...toChildren(children),
  );
}
