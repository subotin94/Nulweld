import { Component, Effect, createApp, inject } from '@nulweld/web';
import { createRouter, RouterView, ROUTER_TOKEN } from '@nulweld/router';
import type { RouterMode } from '@nulweld/router';
import { createI18n, I18N_TOKEN } from '@nulweld/i18n';
import { nulweldUI, RcDialogHost, RcSpinner, RcToastHost } from '@nulweld/ui';
import { messages } from './i18n/messages.ts';
import { SHOWCASE_TAB_TOKEN, createShowcaseTabSignal } from './data/ui-state.ts';
import { LinkButton } from './components/link-button.tsx';
import { SiteHeader } from './components/site-header.tsx';
import { SiteFooter } from './components/site-footer.tsx';
import { SearchModal, SEARCH_TOKEN, createSearchService } from './components/search-modal.tsx';
import HomePage from './pages/home.tsx';
import DocsPage from './pages/docs.tsx';
import ComponentsPage from './pages/components.tsx';
import PlaygroundPage from './pages/playground.tsx';

export function NotFoundPage() {
  const { t } = inject(I18N_TOKEN);
  return (
    <div class="nw-container nw-not-found">
      <span class="nw-not-found-code">404</span>
      <h1 class="nw-page-title">{t('SITE.NOT_FOUND_TITLE')}</h1>
      <p class="nw-page-subtitle">{t('SITE.NOT_FOUND_DESC')}</p>
      <LinkButton to="/" status="primary">
        {t('SITE.BACK_HOME')}
      </LinkButton>
    </div>
  );
}

@Component()
class ScrollManager extends Component {
  private readonly router = inject(ROUTER_TOKEN);

  @Effect()
  scrollToTop() {
    const current = this.router.current.value;
    if (typeof window !== 'undefined' && typeof window.scrollTo === 'function' && !current.hash) {
      window.scrollTo({ top: 0, left: 0 });
    }
  }

  render() {
    return null;
  }
}

export function AppShell() {
  return (
    <div class="nw-site">
      <ScrollManager />
      <SiteHeader />
      <main id="main-content" class="nw-main">
        <RouterView
          loading={
            <div class="nw-loading-center">
              <RcSpinner size="md" status="primary" message="Loading..." />
            </div>
          }
        />
      </main>
      <SiteFooter />
      <SearchModal />
      <RcDialogHost />
      <RcToastHost position="bottom-right" />
    </div>
  );
}

export function createDemoApp(opts?: {
  mode?: RouterMode;
  initialPath?: string;
  stylesHref?: string | null;
}) {
  const mode = opts?.mode ?? (typeof window !== 'undefined' ? 'history' : 'memory');
  const i18n = createI18n({
    locale: 'en',
    fallbackLocale: 'en',
    messages,
  });

  const router = createRouter({
    mode,
    ...(opts?.initialPath !== undefined ? { initialPath: opts.initialPath } : {}),
    fallback: NotFoundPage,
    routes: [
      { path: '/', component: HomePage },
      { path: '/docs', component: DocsPage },
      { path: '/docs/:slug', component: DocsPage },
      { path: '/components', component: ComponentsPage },
      { path: '/components/:name', component: ComponentsPage },
      { path: '/playground', component: PlaygroundPage },
    ],
  });

  const ui = nulweldUI({
    theme: 'default',
    stylesHref:
      opts?.stylesHref !== undefined
        ? opts.stylesHref
        : '/packages/styles/nulweld-styles.css',
  });

  const app = createApp(AppShell);
  app.provide(SEARCH_TOKEN, createSearchService());
  app.provide(SHOWCASE_TAB_TOKEN, createShowcaseTabSignal());
  app.use(i18n).use(router).use(ui);
  return app;
}

if (typeof document !== 'undefined') {
  const mountEl = document.getElementById('app');
  if (mountEl) {
    const app = createDemoApp();
    app.mount(mountEl);
  }
}
