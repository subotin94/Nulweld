import { Component, Effect, createApp, createHead, getSsrState, HEAD_TOKEN, inject } from '@nulweld/web';
import { createRouter, RouterView, ROUTER_TOKEN } from '@nulweld/router';
import type { RouterMode } from '@nulweld/router';
import { createI18n, I18N_TOKEN } from '@nulweld/i18n';
import { nulweldComponents, NcDialogHost, NcSpinner, NcToastHost, THEME_TOKEN } from '@nulweld/components';
import { messages } from './i18n/messages.ts';
import type { LocaleCode } from './i18n/messages.ts';
import {
  SHOWCASE_TAB_TOKEN,
  TOAST_POSITION_TOKEN,
  createShowcaseTabSignal,
  createToastPositionSignal,
} from './data/ui-state.ts';
import {
  buildSiteHeadDefaults,
  resolveComponentsHead,
  resolveDocsHead,
  resolveHomeHead,
  resolveNotFoundHead,
  resolvePlaygroundHead,
} from './seo.ts';
import { SiteHeader } from './components/site-header.tsx';
import { SiteFooter } from './components/site-footer.tsx';
import { SearchModal, SEARCH_TOKEN, createSearchService } from './components/search-modal.tsx';
import HomePage from './pages/home.tsx';
import { NotFoundPage } from './pages/not-found.tsx';

export { NotFoundPage };

const THEME_STORAGE_KEY = 'nulweld-demo-theme';
const THEME_COOKIE_NAME = 'nw-theme';
const LOCALE_COOKIE_NAME = 'nw-locale';

function readCookie(name: string): string | null {
  try {
    if (typeof document === 'undefined' || !document.cookie) return null;
    const prefix = `${name}=`;
    const parts = document.cookie.split(';');
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i].trim();
      if (part.startsWith(prefix)) {
        return decodeURIComponent(part.slice(prefix.length));
      }
    }
  } catch {}
  return null;
}

function writePreferenceCookie(name: string, value: string): void {
  try {
    if (typeof document === 'undefined') return;
    document.cookie = `${name}=${encodeURIComponent(value)}; Path=/; Max-Age=31536000; SameSite=Lax`;
  } catch {}
}

function readSavedDemoTheme(): 'default' | 'dark' {
  const ssrState = getSsrState() as { theme?: string } | undefined;
  if (ssrState?.theme === 'default' || ssrState?.theme === 'dark') return ssrState.theme;
  const cookie = readCookie(THEME_COOKIE_NAME);
  if (cookie === 'default' || cookie === 'light') return 'default';
  if (cookie === 'dark') return 'dark';
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      const saved = window.localStorage.getItem(THEME_STORAGE_KEY);
      if (saved === 'dark' || saved === 'default') return saved;
    }
  } catch {}
  return 'dark';
}

function readSavedDemoLocale(): LocaleCode {
  const ssrState = getSsrState() as { locale?: string } | undefined;
  if (ssrState?.locale === 'de' || ssrState?.locale === 'en') return ssrState.locale;
  const cookie = readCookie(LOCALE_COOKIE_NAME);
  if (cookie === 'de' || cookie === 'en') return cookie;
  return 'en';
}

@Component()
class AppStateSync extends Component {
  private readonly router = inject(ROUTER_TOKEN);
  private readonly themeService = inject(THEME_TOKEN);
  private readonly i18n = inject(I18N_TOKEN);
  private readonly head = inject(HEAD_TOKEN, { optional: true });

  private prevPath: string | null = null;

  @Effect()
  scrollToTopOnNavigate() {
    const current = this.router.current.value;
    const changed = this.prevPath !== null && this.prevPath !== current.path;
    this.prevPath = current.path;
    if (
      changed &&
      typeof window !== 'undefined' &&
      typeof window.scrollTo === 'function' &&
      !current.hash
    ) {
      window.scrollTo({ top: 0, left: 0 });
    }
  }

  @Effect()
  persistTheme() {
    const active = this.themeService.theme.value;
    writePreferenceCookie(THEME_COOKIE_NAME, active);
    try {
      if (typeof window !== 'undefined' && window.localStorage) {
        window.localStorage.setItem(THEME_STORAGE_KEY, active);
      }
    } catch {}
  }

  @Effect()
  persistLocale() {
    const active = this.i18n.locale.value as LocaleCode;
    writePreferenceCookie(LOCALE_COOKIE_NAME, active);
    this.head?.setDefaults({
      htmlAttrs: { lang: active },
      og: { locale: active === 'de' ? 'de_DE' : 'en_US' },
    });
  }

  render() {
    return null;
  }
}

export function AppShell() {
  const toastPos = inject(TOAST_POSITION_TOKEN, { optional: true });
  return (
    <div class="nw-site">
      <AppStateSync />
      <SiteHeader />
      <main id="main-content" class="nw-main">
        <RouterView
          loading={
            <div class="nw-loading-center">
              <NcSpinner size="md" status="primary" message="Loading..." />
            </div>
          }
        />
      </main>
      <SiteFooter />
      <SearchModal />
      <NcDialogHost />
      <NcToastHost position={toastPos ? toastPos.value : 'bottom-right'} />
    </div>
  );
}

export interface CreateDemoAppOptions {
  mode?: RouterMode;
  initialPath?: string;
  theme?: 'default' | 'dark';
  locale?: LocaleCode;
  siteUrl?: string;
  stylesHref?: string | null;
}

export function createDemoApp(opts?: CreateDemoAppOptions) {
  const mode = opts?.mode ?? (typeof window !== 'undefined' ? 'history' : 'memory');
  const ssrState = getSsrState() as { siteUrl?: string } | undefined;
  const siteUrl =
    opts?.siteUrl ??
    ssrState?.siteUrl ??
    (typeof window !== 'undefined' && window.location?.origin && window.location.origin !== 'null'
      ? window.location.origin
      : '');
  const initialTheme = opts?.theme ?? readSavedDemoTheme();
  const initialLocale: LocaleCode = opts?.locale === 'de' ? 'de' : opts?.locale === 'en' ? 'en' : readSavedDemoLocale();

  const head = createHead(
    buildSiteHeadDefaults({
      siteUrl,
      locale: initialLocale,
      theme: initialTheme,
    }),
  );

  const i18n = createI18n({
    locale: initialLocale,
    fallbackLocale: 'en',
    messages,
  });

  const router = createRouter({
    mode,
    viewTransitions: mode !== 'memory',
    ...(opts?.initialPath !== undefined ? { initialPath: opts.initialPath } : {}),
    fallback: NotFoundPage,
    fallbackHead: (route) => resolveNotFoundHead(route),
    routes: [
      {
        path: '/',
        component: HomePage,
        head: () => resolveHomeHead(siteUrl),
      },
      {
        path: '/docs',
        load: () => import('./pages/docs.tsx'),
        head: (route) => resolveDocsHead(route, siteUrl),
      },
      {
        path: '/docs/:slug',
        load: () => import('./pages/docs.tsx'),
        head: (route) => resolveDocsHead(route, siteUrl),
      },
      {
        path: '/components',
        load: () => import('./pages/components.tsx'),
        head: (route) => resolveComponentsHead(route, siteUrl),
      },
      {
        path: '/components/:name',
        load: () => import('./pages/components.tsx'),
        head: (route) => resolveComponentsHead(route, siteUrl),
      },
      {
        path: '/playground',
        load: () => import('./pages/playground.tsx'),
        head: () => resolvePlaygroundHead(siteUrl),
      },
    ],
  });

  const ui = nulweldComponents({
    theme: initialTheme,
    stylesHref:
      opts?.stylesHref !== undefined
        ? opts.stylesHref
        : '/packages/styles/nulweld-styles.css',
  });

  const app = createApp(AppShell);
  app.provide(SEARCH_TOKEN, createSearchService());
  app.provide(SHOWCASE_TAB_TOKEN, createShowcaseTabSignal());
  app.provide(TOAST_POSITION_TOKEN, createToastPositionSignal());
  app.use(head).use(i18n).use(router).use(ui);
  return app;
}

if (typeof document !== 'undefined') {
  const mountEl = document.getElementById('app');
  if (mountEl) {
    const app = createDemoApp();
    const router = app.inject(ROUTER_TOKEN);
    void router.isReady().then(() => {
      app.mount(mountEl, { hydrate: 'auto' });
    });
  }
}
