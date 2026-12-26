import { useSignal, useEffect } from '@nulweld/web';
import { Link, useRoute } from '@nulweld/router';
import { useI18n } from '@nulweld/i18n';
import {
  RcNavbar,
  RcButton,
  RcBadge,
  RcIcon,
  RcTooltip,
  useTheme,
} from '@nulweld/ui';
import type { LocaleCode } from '../i18n/messages.ts';
import { useSearch } from './search-modal.tsx';
import { NulweldLogo } from './nulweld-logo.tsx';

const LOCALES: readonly LocaleCode[] = ['en', 'de', 'hr'];

export function SiteHeader() {
  const { locale, setLocale, t } = useI18n();
  const { theme, toggleTheme } = useTheme();
  const search = useSearch();
  const route = useRoute();
  const mobileOpen = useSignal(false);
  const isDark = theme.value === 'dark';

  // Close mobile drawer when route changes
  useEffect(() => {
    mobileOpen.value = false;
  }, [route.fullPath]);

  // Escape closes mobile drawer
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return;
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape' && mobileOpen.peek()) {
        mobileOpen.value = false;
      }
    };
    window.addEventListener('keydown', onKey);
    return () => {
      if (typeof window.removeEventListener === 'function') {
        window.removeEventListener('keydown', onKey);
      }
    };
  }, []);

  return (
    <header class="nw-header-wrap">
      <a href="#main-content" class="nw-skip-link">
        {t('SITE.SKIP_TO_CONTENT')}
      </a>

      <RcNavbar position="sticky" color="default" class="nw-navbar">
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
              <Link to="/docs" class="nw-nav-link" activeClass="nw-nav-link--active">
                <span>{t('SITE.NAV_DOCS')}</span>
              </Link>
              <Link to="/components" class="nw-nav-link" activeClass="nw-nav-link--active">
                <span>{t('SITE.NAV_COMPONENTS')}</span>
                <RcBadge status="primary" variant="outline" size="sm">30</RcBadge>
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
              onClick={() => search.openSearch()}
              aria-label={t('SITE.SEARCH_TITLE')}
            >
              <RcIcon name="search" size="15px" status="secondary" />
              <span class="nw-search-trigger-label">{t('SITE.SEARCH_BUTTON')}</span>
              <span class="nw-search-trigger-keys" aria-hidden="true">
                <kbd class="nw-kbd">Ctrl</kbd>
                <kbd class="nw-kbd">K</kbd>
              </span>
            </button>

            <div class="nw-header-badge-wrap">
              <RcTooltip text={t('SITE.ZERO_DEPS_TOOLTIP')} position="bottom">
                <RcBadge status="success" variant="outline" size="sm" tabindex={0}>
                  {t('SITE.ZERO_DEPS')}
                </RcBadge>
              </RcTooltip>
            </div>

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

            <RcTooltip
              text={isDark ? t('SITE.SWITCH_TO_LIGHT') : t('SITE.SWITCH_TO_DARK')}
              position="left"
            >
              <RcButton
                variant="outline"
                status="secondary"
                size="sm"
                class="nw-theme-toggle"
                onClick={() => toggleTheme()}
                aria-label={isDark ? t('SITE.SWITCH_TO_LIGHT') : t('SITE.SWITCH_TO_DARK')}
              >
                <RcIcon name={isDark ? 'sun' : 'moon'} size="15px" />
                <span class="nw-theme-label">{isDark ? t('SITE.THEME_LIGHT') : t('SITE.THEME_DARK')}</span>
              </RcButton>
            </RcTooltip>

            <RcButton
              variant="ghost"
              status="secondary"
              size="sm"
              iconOnly
              class="nw-mobile-menu-btn"
              aria-label={mobileOpen.value ? t('SITE.MENU_CLOSE') : t('SITE.MENU_OPEN')}
              aria-expanded={mobileOpen.value ? 'true' : 'false'}
              onClick={() => {
                mobileOpen.value = !mobileOpen.value;
              }}
            >
              <RcIcon name={mobileOpen.value ? 'close' : 'menu'} size="18px" />
            </RcButton>
          </div>
        </div>
      </RcNavbar>

      {mobileOpen.value ? (
        <div
          class="nw-mobile-drawer-backdrop"
          role="presentation"
          onClick={(ev: MouseEvent) => {
            if (ev.target === ev.currentTarget) mobileOpen.value = false;
          }}
        >
          <nav class="nw-mobile-drawer" aria-label="Mobile navigation">
            <div class="nw-mobile-drawer-links">
              <Link to="/" exact class="nw-mobile-link" activeClass="nw-mobile-link--active">
                <RcIcon name="home" size="16px" />
                <span>{t('SITE.NAV_HOME')}</span>
              </Link>
              <Link to="/docs" class="nw-mobile-link" activeClass="nw-mobile-link--active">
                <RcIcon name="book" size="16px" />
                <span>{t('SITE.NAV_DOCS')}</span>
              </Link>
              <Link to="/components" class="nw-mobile-link" activeClass="nw-mobile-link--active">
                <RcIcon name="cube" size="16px" />
                <span>{t('SITE.NAV_COMPONENTS')}</span>
                <RcBadge status="primary" size="sm">30</RcBadge>
              </Link>
              <Link to="/playground" class="nw-mobile-link" activeClass="nw-mobile-link--active">
                <RcIcon name="zap" size="16px" />
                <span>{t('SITE.NAV_PLAYGROUND')}</span>
              </Link>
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
              <RcButton
                variant="outline"
                status="secondary"
                size="sm"
                onClick={() => toggleTheme()}
              >
                <RcIcon name={isDark ? 'sun' : 'moon'} size="15px" />
                <span>{isDark ? t('SITE.THEME_LIGHT') : t('SITE.THEME_DARK')}</span>
              </RcButton>
            </div>
          </nav>
        </div>
      ) : null}
    </header>
  );
}
