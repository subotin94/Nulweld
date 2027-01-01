import { Component, Signal, Effect, inject } from '@nulweld/web';
import { Link, ROUTER_TOKEN } from '@nulweld/router';
import { I18N_TOKEN } from '@nulweld/i18n';
import {
  NcNavbar,
  NcButton,
  NcBadge,
  NcIcon,
  NcTooltip,
  THEME_TOKEN,
} from '@nulweld/components';
import type { LocaleCode } from '../i18n/messages.ts';
import { SEARCH_TOKEN } from './search-modal.tsx';
import { NulweldLogo } from './nulweld-logo.tsx';
import { GitHubIcon, NpmIcon, GITHUB_REPO_URL, NPM_PACKAGE_URL } from './github-icon.tsx';

const LOCALES: readonly LocaleCode[] = ['en', 'de'];

@Component()
export class SiteHeader extends Component {
  private readonly i18n = inject(I18N_TOKEN);
  private readonly themeService = inject(THEME_TOKEN);
  private readonly search = inject(SEARCH_TOKEN);
  private readonly router = inject(ROUTER_TOKEN);

  @Signal() mobileOpen: boolean = false;

  private headerRef: { current: HTMLElement | null } = { current: null };
  private scrolled: boolean = false;
  private scrollRafId: number | null = null;
  private lastFullPath: string | null = null;
  private removeKeyListener: (() => void) | null = null;
  private removeScrollListener: (() => void) | null = null;

  @Effect()
  closeDrawerOnRouteChange() {
    const currentPath = this.router.current.value.fullPath;
    if (this.lastFullPath !== null && currentPath !== this.lastFullPath) {
      this.mobileOpen = false;
    }
    this.lastFullPath = currentPath;
  }

  afterViewInit() {
    if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return;
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape' && this.mobileOpen) {
        this.mobileOpen = false;
      }
    };
    const syncScrolled = () => {
      this.scrollRafId = null;
      const next = (window.scrollY || 0) > 12;
      if (next !== this.scrolled) {
        this.scrolled = next;
        const headerEl = this.headerRef.current;
        if (headerEl && headerEl.classList) {
          headerEl.classList.toggle('nw-header-wrap--scrolled', next);
        }
      }
    };
    const onScroll = () => {
      if (this.scrollRafId !== null) return;
      if (typeof requestAnimationFrame === 'function') {
        this.scrollRafId = requestAnimationFrame(syncScrolled);
      } else {
        syncScrolled();
      }
    };
    syncScrolled();
    window.addEventListener('keydown', onKey);
    window.addEventListener('scroll', onScroll, { passive: true });
    this.removeKeyListener = () => {
      if (typeof window.removeEventListener === 'function') {
        window.removeEventListener('keydown', onKey);
      }
    };
    this.removeScrollListener = () => {
      if (typeof window.removeEventListener === 'function') {
        window.removeEventListener('scroll', onScroll);
      }
    };
  }

  onDestroy() {
    if (this.removeKeyListener) {
      this.removeKeyListener();
      this.removeKeyListener = null;
    }
    if (this.removeScrollListener) {
      this.removeScrollListener();
      this.removeScrollListener = null;
    }
    if (this.scrollRafId !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(this.scrollRafId);
      this.scrollRafId = null;
    }
  }

  render() {
    const { locale, setLocale, t } = this.i18n;
    const { theme, toggleTheme } = this.themeService;
    const isDark = theme.value === 'dark';
    const currentPath = this.router.current.value.path;
    const isDocsActive = currentPath === '/docs' || currentPath.startsWith('/docs/');

    return (
      <header
        ref={this.headerRef}
        class={this.scrolled ? 'nw-header-wrap nw-header-wrap--scrolled' : 'nw-header-wrap'}
      >
        <a href="#main-content" class="nw-skip-link">
          {t('SITE.SKIP_TO_CONTENT')}
        </a>

        <NcNavbar position="sticky" color="default" class="nw-navbar">
          <div class="nw-navbar-inner">
            <div class="nw-navbar-left">
              <Link to="/" exact class="nw-brand">
                <span class="nw-brand-mark" aria-hidden="true">
                  <NulweldLogo size={28} />
                </span>
                <span class="nw-brand-name">{t('SITE.BRAND')}</span>
                <span class="nw-brand-version">{t('SITE.VERSION')}</span>
              </Link>

              <nav class="nw-nav-desktop" aria-label="Primary">
                <Link
                  to="/docs/getting-started"
                  class={isDocsActive ? 'nw-nav-link nw-nav-link--active' : 'nw-nav-link'}
                  activeClass=""
                >
                  <span>{t('SITE.NAV_DOCS')}</span>
                </Link>
                <Link to="/components" class="nw-nav-link" activeClass="nw-nav-link--active">
                  <span>{t('SITE.NAV_COMPONENTS')}</span>
                  <NcBadge status="primary" variant="outline" size="sm">38</NcBadge>
                </Link>
                <Link to="/playground" class="nw-nav-link" activeClass="nw-nav-link--active">
                  <span>{t('SITE.NAV_PLAYGROUND')}</span>
                </Link>
              </nav>
            </div>

            <div class="nw-navbar-right">
              <button
                type="button"
                class="nw-search-trigger"
                onClick={() => this.search.openSearch()}
                aria-label={t('SITE.SEARCH_TITLE')}
              >
                <NcIcon name="search" size="15px" status="secondary" />
                <span class="nw-search-trigger-label">{t('SITE.SEARCH_BUTTON')}</span>
                <span class="nw-search-trigger-keys" aria-hidden="true">
                  <kbd class="nw-kbd">Ctrl</kbd>
                  <kbd class="nw-kbd">K</kbd>
                </span>
              </button>

              <NcTooltip text={t('SITE.GITHUB_STAR_TOOLTIP')} position="bottom">
                <a
                  href={GITHUB_REPO_URL}
                  target="_blank"
                  rel="noopener noreferrer"
                  class="nw-github-btn"
                  aria-label={t('SITE.GITHUB_STAR')}
                >
                  <GitHubIcon size={15} />
                  <NcIcon name="star" size="12px" status="warning" />
                  <span class="nw-github-btn-label">{t('SITE.GITHUB_STAR_SHORT')}</span>
                </a>
              </NcTooltip>

              <NcTooltip class="nw-npm-tooltip" text={t('SITE.NPM_TOOLTIP')} position="bottom">
                <a
                  href={NPM_PACKAGE_URL}
                  target="_blank"
                  rel="noopener noreferrer"
                  class="nw-npm-btn"
                  aria-label={t('SITE.NPM_VIEW')}
                >
                  <NpmIcon size={15} />
                  <span class="nw-npm-btn-label">{t('SITE.NPM')}</span>
                </a>
              </NcTooltip>

              <div class="nw-lang-group" role="group" aria-label="Language">
                {LOCALES.map((code) => (
                  <button
                    key={code}
                    type="button"
                    class={locale.value === code ? 'nw-lang-btn nw-lang-btn--active' : 'nw-lang-btn'}
                    aria-pressed={locale.value === code ? 'true' : 'false'}
                    onClick={() => setLocale(code)}
                  >
                    {code.toUpperCase()}
                  </button>
                ))}
              </div>

              <NcTooltip
                text={isDark ? t('SITE.SWITCH_TO_LIGHT') : t('SITE.SWITCH_TO_DARK')}
                position="left"
              >
                <NcButton
                  variant="outline"
                  status="secondary"
                  size="sm"
                  class="nw-theme-toggle"
                  onClick={() => toggleTheme()}
                  aria-label={isDark ? t('SITE.SWITCH_TO_LIGHT') : t('SITE.SWITCH_TO_DARK')}
                >
                  <NcIcon name={isDark ? 'sun' : 'moon'} size="15px" />
                  <span class="nw-theme-label">{isDark ? t('SITE.THEME_LIGHT') : t('SITE.THEME_DARK')}</span>
                </NcButton>
              </NcTooltip>

              <NcButton
                variant="ghost"
                status="secondary"
                size="sm"
                iconOnly
                class="nw-mobile-menu-btn"
                aria-label={this.mobileOpen ? t('SITE.MENU_CLOSE') : t('SITE.MENU_OPEN')}
                aria-expanded={this.mobileOpen ? 'true' : 'false'}
                onClick={() => {
                  this.mobileOpen = !this.mobileOpen;
                }}
              >
                <NcIcon name={this.mobileOpen ? 'close' : 'menu'} size="18px" />
              </NcButton>
            </div>
          </div>
        </NcNavbar>

        {this.mobileOpen ? (
          <div
            class="nw-mobile-drawer-backdrop"
            role="presentation"
            onClick={(ev: MouseEvent) => {
              if (ev.target === ev.currentTarget) this.mobileOpen = false;
            }}
          >
            <nav class="nw-mobile-drawer" aria-label="Mobile navigation">
              <div class="nw-mobile-drawer-links">
                <Link to="/" exact class="nw-mobile-link" activeClass="nw-mobile-link--active">
                  <NcIcon name="home" size="16px" />
                  <span>{t('SITE.NAV_HOME')}</span>
                </Link>
                <Link
                  to="/docs/getting-started"
                  class={isDocsActive ? 'nw-mobile-link nw-mobile-link--active' : 'nw-mobile-link'}
                  activeClass=""
                >
                  <NcIcon name="book" size="16px" />
                  <span>{t('SITE.NAV_DOCS')}</span>
                </Link>
                <Link to="/components" class="nw-mobile-link" activeClass="nw-mobile-link--active">
                  <NcIcon name="cube" size="16px" />
                  <span>{t('SITE.NAV_COMPONENTS')}</span>
                  <NcBadge status="primary" size="sm">38</NcBadge>
                </Link>
                <Link to="/playground" class="nw-mobile-link" activeClass="nw-mobile-link--active">
                  <NcIcon name="zap" size="16px" />
                  <span>{t('SITE.NAV_PLAYGROUND')}</span>
                </Link>
                <a
                  href={GITHUB_REPO_URL}
                  target="_blank"
                  rel="noopener noreferrer"
                  class="nw-mobile-link nw-mobile-link--github"
                >
                  <GitHubIcon size={16} />
                  <span>{t('SITE.GITHUB_STAR')}</span>
                  <NcIcon name="star" size="14px" status="warning" />
                </a>
                <a
                  href={NPM_PACKAGE_URL}
                  target="_blank"
                  rel="noopener noreferrer"
                  class="nw-mobile-link nw-mobile-link--npm"
                >
                  <NpmIcon size={16} />
                  <span>{t('SITE.NPM_VIEW')}</span>
                  <NcIcon name="external-link" size="13px" status="secondary" />
                </a>
              </div>

              <div class="nw-mobile-drawer-footer">
                <div class="nw-lang-group" role="group" aria-label="Language mobile">
                  {LOCALES.map((code) => (
                    <button
                      key={code}
                      type="button"
                      class={locale.value === code ? 'nw-lang-btn nw-lang-btn--active' : 'nw-lang-btn'}
                      aria-pressed={locale.value === code ? 'true' : 'false'}
                      onClick={() => setLocale(code)}
                    >
                      {code.toUpperCase()}
                    </button>
                  ))}
                </div>
                <NcButton
                  variant="outline"
                  status="secondary"
                  size="sm"
                  onClick={() => toggleTheme()}
                >
                  <NcIcon name={isDark ? 'sun' : 'moon'} size="15px" />
                  <span>{isDark ? t('SITE.THEME_LIGHT') : t('SITE.THEME_DARK')}</span>
                </NcButton>
              </div>
            </nav>
          </div>
        ) : null}
      </header>
    );
  }
}
