import { getSsrState, inject } from '@nulweld/web';
import { Link } from '@nulweld/router';
import { I18N_TOKEN } from '@nulweld/i18n';
import { NcBadge, NcIcon } from '@nulweld/components';
import { NulweldLogo } from './nulweld-logo.tsx';
import {
  GitHubIcon,
  NpmIcon,
  GITHUB_REPO_URL,
  GITHUB_ISSUES_URL,
  NPM_PACKAGE_URL,
  NPM_CREATE_PACKAGE_URL,
} from './github-icon.tsx';

export function SiteFooter() {
  const { t } = inject(I18N_TOKEN);
  const ssrState = getSsrState() as { siteUrl?: string } | undefined;
  const showSitemap = Boolean(ssrState?.siteUrl);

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
              <NcBadge status="success" variant="outline" size="sm">0 deps</NcBadge>
              <NcBadge status="primary" variant="outline" size="sm">Runtime SSR</NcBadge>
              <NcBadge status="info" variant="outline" size="sm">Node 24+ ESM</NcBadge>
            </div>
            <div class="nw-footer-cta-row">
              <a
                href={GITHUB_REPO_URL}
                target="_blank"
                rel="noopener noreferrer"
                class="nw-footer-star-btn"
              >
                <GitHubIcon size={15} />
                <NcIcon name="star" size="13px" status="warning" />
                <span>{t('FOOTER.STAR_CTA')}</span>
              </a>
              <a
                href={NPM_PACKAGE_URL}
                target="_blank"
                rel="noopener noreferrer"
                class="nw-footer-npm-btn"
              >
                <NpmIcon size={15} />
                <span>{t('FOOTER.NPM_CTA')}</span>
              </a>
            </div>
          </div>

          <div class="nw-footer-col">
            <div class="nw-footer-heading">{t('FOOTER.COL_DOCS')}</div>
            <Link to="/docs/getting-started" class="nw-footer-link">Getting Started</Link>
            <Link to="/docs/workspace-monorepo" class="nw-footer-link">Workspace &amp; Monorepo</Link>
            <Link to="/docs/shared-libs-boundaries" class="nw-footer-link">Shared Libs &amp; Boundaries</Link>
            <Link to="/docs/server-kernel" class="nw-footer-link">Backend Server &amp; Standalone API</Link>
            <Link to="/docs/backend-services-di" class="nw-footer-link">Backend Services &amp; Scopes</Link>
            <Link to="/docs/orm-database" class="nw-footer-link">Data Mapper ORM</Link>
          </div>

          <div class="nw-footer-col">
            <div class="nw-footer-heading">{t('FOOTER.COL_EXPLORE')}</div>
            <Link to="/docs/core-signals" class="nw-footer-link">Core Signals &amp; Primitives</Link>
            <Link to="/docs/fullstack-ssr-architecture" class="nw-footer-link">Full-Stack &amp; Single-Port SSR</Link>
            <Link to="/components" class="nw-footer-link">All 38 UI Components</Link>
            <Link to="/playground?tab=signals" class="nw-footer-link">Signals DAG Lab</Link>
            <Link to="/playground?tab=pipeline" class="nw-footer-link">Pipeline &amp; Guards Lab</Link>
            <Link to="/playground?tab=architecture" class="nw-footer-link">Architecture &amp; Boundaries Lab</Link>
          </div>

          <div class="nw-footer-col">
            <div class="nw-footer-heading">{t('FOOTER.COL_STACK')}</div>
            <Link to="/docs/middleware-guards-pipeline" class="nw-footer-link">Middleware &amp; Custom Guards</Link>
            <Link to="/docs/cli-deployment" class="nw-footer-link">CLI &amp; Production Builds</Link>
            <Link to="/docs/ai-mcp-workflows" class="nw-footer-link">AI &amp; Built-In MCP Server</Link>
            <a href={GITHUB_REPO_URL} target="_blank" rel="noopener noreferrer" class="nw-footer-link">{t('FOOTER.GITHUB_REPO')}</a>
            <a href={GITHUB_ISSUES_URL} target="_blank" rel="noopener noreferrer" class="nw-footer-link">{t('FOOTER.GITHUB_ISSUES')}</a>
            <a href={NPM_PACKAGE_URL} target="_blank" rel="noopener noreferrer" class="nw-footer-link">{t('FOOTER.NPM_PACKAGE')}</a>
            <a href={NPM_CREATE_PACKAGE_URL} target="_blank" rel="noopener noreferrer" class="nw-footer-link">{t('FOOTER.NPM_CREATE')}</a>
            <a href="/llms.txt" class="nw-footer-link">llms.txt (Agent Index)</a>
            <a href="/llms-full.txt" class="nw-footer-link">llms-full.txt (Full Manual)</a>
            {showSitemap ? <a href="/sitemap.xml" class="nw-footer-link">sitemap.xml</a> : null}
          </div>
        </div>

        <div class="nw-footer-bottom">
          <span>{t('FOOTER.LICENSE')}</span>
          <span class="nw-mono">nulweld · 12 packages · 38 Nc* components · 775 tokens · 0 external deps</span>
        </div>
      </div>
    </footer>
  );
}
