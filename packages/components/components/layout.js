// @ts-check
/**
 * @nulweld/components — NcLayout (`<nc-layout>` + `<nc-navbar>` + `<nc-sidenav-container>`).
 * Zero external dependencies; browser-safe.
 */

import { h } from '../../core/index.js';
import { cx, unwrap, toChildren } from './shared.js';
import { NcNavbar, NcNavbarBrand, NcNavbarSpacer, NcNavbarActions } from './navbar.js';
import { NcDialogHost } from './dialog.js';
import { NcToastHost } from './toast.js';

/**
 * `<nc-layout>` — Application shell composing Nulweld `<nc-navbar>`,
 * `<nc-sidenav-container>` / `<nc-sidenav>` / `<nc-sidenav-content>`, and
 * automatic `<NcDialogHost />` + `<NcToastHost />`.
 *
 * @param {{
 *   title?: any,
 *   sidebar?: any,
 *   navbar?: any,
 *   navbarColor?: 'default' | 'primary',
 *   sidebarOpen?: boolean,
 *   embedded?: boolean,
 *   children?: any,
 *   class?: string,
 *   className?: string,
 *   [key: string]: any
 * }} [props]
 */
export function NcLayout(props = {}) {
  const {
    title,
    sidebar,
    navbar,
    navbarColor = 'default',
    sidebarOpen = true,
    embedded = false,
    children,
    class: cls,
    className,
    ...rest
  } = props;

  const hasHeader = Boolean(title || navbar);
  const isSidebarOpen = Boolean(unwrap(sidebarOpen));
  const isEmbedded = Boolean(unwrap(embedded));

  return h(
    'nc-layout',
    {
      ...rest,
      class: cx('nc-layout', isEmbedded && 'nc-layout-embedded', cls, className),
    },
    hasHeader
      ? h(
          NcNavbar,
          { color: navbarColor, position: isEmbedded ? 'static' : 'sticky' },
          title ? h(NcNavbarBrand, null, title) : null,
          title && navbar ? h(NcNavbarSpacer, null) : null,
          navbar
            ? title
              ? h(NcNavbarActions, null, navbar)
              : navbar
            : null,
        )
      : null,
    h(
      'nc-sidenav-container',
      { class: 'nc-sidenav-container nc-layout-body' },
      sidebar
        ? h(
            'nc-sidenav',
            {
              class: cx(
                'nc-sidenav',
                'nc-sidenav-mode-side',
                'nc-sidenav-start',
                isSidebarOpen && 'nc-sidenav-open',
              ),
              'aria-label': 'Sidebar navigation',
            },
            h('div', { class: 'nc-sidenav-inner nc-layout-sidebar-inner' }, sidebar),
          )
        : null,
      h(
        'nc-sidenav-content',
        { class: 'nc-sidenav-content nc-layout-main' },
        h(isEmbedded ? 'div' : 'main', { class: 'nc-layout-content' }, ...toChildren(children)),
      ),
    ),
    !isEmbedded ? h(NcDialogHost, null) : null,
    !isEmbedded ? h(NcToastHost, null) : null,
  );
}
