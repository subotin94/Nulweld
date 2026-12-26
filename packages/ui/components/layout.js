// @ts-check
/**
 * @nulweld/ui — RcLayout (`<rc-layout>` + `<rc-navbar>` + `<rc-sidenav-container>`).
 * Zero external dependencies; browser-safe.
 */

import { h } from '../../core/index.js';
import { cx, unwrap, toChildren } from './shared.js';
import { RcNavbar, RcNavbarBrand, RcNavbarSpacer, RcNavbarActions } from './navbar.js';
import { RcDialogHost } from './dialog.js';
import { RcToastHost } from './toast.js';

/**
 * `<rc-layout>` — Application shell composing real Resolve `<rc-navbar>`,
 * `<rc-sidenav-container>` / `<rc-sidenav>` / `<rc-sidenav-content>`, and
 * automatic `<RcDialogHost />` + `<RcToastHost />`.
 *
 * @param {{
 *   title?: any,
 *   sidebar?: any,
 *   navbar?: any,
 *   navbarColor?: 'default' | 'primary',
 *   sidebarOpen?: boolean,
 *   children?: any,
 *   class?: string,
 *   className?: string,
 *   [key: string]: any
 * }} [props]
 */
export function RcLayout(props = {}) {
  const {
    title,
    sidebar,
    navbar,
    navbarColor = 'default',
    sidebarOpen = true,
    children,
    class: cls,
    className,
    ...rest
  } = props;

  const hasHeader = Boolean(title || navbar);
  const isSidebarOpen = Boolean(unwrap(sidebarOpen));

  return h(
    'rc-layout',
    {
      ...rest,
      class: cx('rc-layout', cls, className),
    },
    hasHeader
      ? h(
          RcNavbar,
          { color: navbarColor, position: 'sticky' },
          title ? h(RcNavbarBrand, null, title) : null,
          title && navbar ? h(RcNavbarSpacer, null) : null,
          navbar
            ? title
              ? h(RcNavbarActions, null, navbar)
              : navbar
            : null,
        )
      : null,
    h(
      'rc-sidenav-container',
      { class: 'rc-sidenav-container rc-layout-body' },
      sidebar
        ? h(
            'rc-sidenav',
            {
              class: cx(
                'rc-sidenav',
                'rc-sidenav-mode-side',
                'rc-sidenav-start',
                isSidebarOpen && 'rc-sidenav-open',
              ),
              'aria-label': 'Sidebar navigation',
            },
            h('div', { class: 'rc-sidenav-inner rc-layout-sidebar-inner' }, sidebar),
          )
        : null,
      h(
        'rc-sidenav-content',
        { class: 'rc-sidenav-content rc-layout-main' },
        h('main', { class: 'rc-layout-content' }, ...toChildren(children)),
      ),
    ),
    h(RcDialogHost, null),
    h(RcToastHost, null),
  );
}
