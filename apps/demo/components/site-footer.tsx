import { inject } from '@nulweld/web';
import { Link } from '@nulweld/router';
import { I18N_TOKEN } from '@nulweld/i18n';
import { RcBadge } from '@nulweld/ui';
import { NulweldLogo } from './nulweld-logo.tsx';

export function SiteFooter() {
  const { t } = inject(I18N_TOKEN);

  return (
    <footer class="nw-footer">
      <div class="nw-footer-inner">
        <div class="nw-footer-grid">
          <div class="nw-footer-brand">
            <Link to="/" exact class="nw-brand">
              <span class="nw-brand-mark" aria-hidden="true">
                <NulweldLogo size={26} />
              </span>
              <span class="nw-brand-name">{t('SITE.BRAND')}</span>
            </Link>
            <p class="nw-footer-tagline">{t('FOOTER.TAGLINE')}</p>
            <div class="nw-footer-badges">
              <RcBadge status="success" variant="outline" size="sm">0 deps</RcBadge>
              <RcBadge status="primary" variant="outline" size="sm">Node 24+</RcBadge>
              <RcBadge status="info" variant="outline" size="sm">Pure ESM</RcBadge>
            </div>
          </div>

          <div class="nw-footer-col">
            <div class="nw-footer-heading">{t('FOOTER.COL_DOCS')}</div>
            <Link to="/docs/getting-started" class="nw-footer-link">Getting Started</Link>
            <Link to="/docs/core-signals" class="nw-footer-link">Core Signals &amp; Primitives</Link>
            <Link to="/docs/schema-validation" class="nw-footer-link">Schema &amp; DTOs</Link>
            <Link to="/docs/server-kernel" class="nw-footer-link">Server Kernel</Link>
            <Link to="/docs/orm-database" class="nw-footer-link">Data Mapper ORM</Link>
          </div>

          <div class="nw-footer-col">
            <div class="nw-footer-heading">{t('FOOTER.COL_EXPLORE')}</div>
            <Link to="/components" class="nw-footer-link">All 30 UI Components</Link>
            <Link to="/components/autocomplete" class="nw-footer-link">RcAutocomplete (New)</Link>
            <Link to="/components/datepicker" class="nw-footer-link">RcDatepicker (New)</Link>
            <Link to="/components/tree" class="nw-footer-link">RcTree &amp; RcVirtualScroll</Link>
            <Link to="/playground" class="nw-footer-link">Interactive Playground</Link>
          </div>

          <div class="nw-footer-col">
            <div class="nw-footer-heading">{t('FOOTER.COL_STACK')}</div>
            <Link to="/playground?tab=signals" class="nw-footer-link">Signals DAG Lab</Link>
            <Link to="/playground?tab=schema" class="nw-footer-link">DTO Validation Lab</Link>
            <Link to="/playground?tab=tokens" class="nw-footer-link">775-Token Theme Explorer</Link>
            <Link to="/playground?tab=architecture" class="nw-footer-link">12-Package Graph</Link>
            <Link to="/docs/cli-deployment" class="nw-footer-link">CLI &amp; Deployment</Link>
          </div>
        </div>

        <div class="nw-footer-bottom">
          <span>{t('FOOTER.LICENSE')}</span>
          <span class="nw-mono">nulweld · 12 packages · 30 components · 775 tokens</span>
        </div>
      </div>
    </footer>
  );
}
