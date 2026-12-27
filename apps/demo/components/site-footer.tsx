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
            <Link to="/docs/frontend-di-plugins" class="nw-footer-link">Frontend DI &amp; Plugins</Link>
            <Link to="/docs/middleware-guards-pipeline" class="nw-footer-link">Middleware &amp; Custom Guards</Link>
            <Link to="/docs/auth-security-realtime" class="nw-footer-link">Auth, Security &amp; Realtime</Link>
            <Link to="/docs/orm-database" class="nw-footer-link">Data Mapper ORM</Link>
          </div>

          <div class="nw-footer-col">
            <div class="nw-footer-heading">{t('FOOTER.COL_EXPLORE')}</div>
            <Link to="/components" class="nw-footer-link">All 38 UI Components</Link>
            <Link to="/components/drawer" class="nw-footer-link">NcDrawer &amp; NcPopover</Link>
            <Link to="/components/stepper" class="nw-footer-link">NcStepper &amp; NcBreadcrumb</Link>
            <Link to="/components/avatar" class="nw-footer-link">NcAvatar &amp; NcSkeleton</Link>
            <Link to="/playground" class="nw-footer-link">Interactive Playground</Link>
          </div>

          <div class="nw-footer-col">
            <div class="nw-footer-heading">{t('FOOTER.COL_STACK')}</div>
            <Link to="/playground?tab=signals" class="nw-footer-link">Signals DAG Lab</Link>
            <Link to="/playground?tab=pipeline" class="nw-footer-link">Pipeline &amp; Guards Lab</Link>
            <Link to="/playground?tab=schema" class="nw-footer-link">DTO Validation Lab</Link>
            <Link to="/playground?tab=tokens" class="nw-footer-link">775-Token Theme Explorer</Link>
            <Link to="/docs/ai-mcp-workflows" class="nw-footer-link">AI &amp; Built-In MCP Server</Link>
          </div>
        </div>

        <div class="nw-footer-bottom">
          <span>{t('FOOTER.LICENSE')}</span>
          <span class="nw-mono">nulweld · 12 packages · 38 components · 775 tokens</span>
        </div>
      </div>
    </footer>
  );
}
