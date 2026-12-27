import { inject } from '@nulweld/web';
import { Link, ROUTER_TOKEN } from '@nulweld/router';
import { I18N_TOKEN } from '@nulweld/i18n';
import {
  RcAlert,
  RcBadge,
  RcIcon,
  RcSelect,
  RcTable,
} from '@nulweld/ui';
import { CodeBlock } from '../components/code-block.tsx';
import { LinkButton } from '../components/link-button.tsx';
import { DocEmbeddedDemo } from '../components/live-demos.tsx';
import { DOC_ARTICLES, DOC_CATEGORIES, findDocBySlug } from '../data/docs.ts';
import { NotFoundPage } from './not-found.tsx';

/**
 * Pure VNode inline-code renderer: converts `` `code` `` segments into
 * `<code class="nw-inline-code">` elements with zero raw HTML parsing.
 */
function renderInlineCode(text: string) {
  if (!text.includes('`')) return text;
  const parts = text.split(/(`[^`]+`)/g);
  return parts.map((part, idx) => {
    if (part.length >= 2 && part.startsWith('`') && part.endsWith('`')) {
      return (
        <code key={idx} class="nw-inline-code">
          {part.slice(1, -1)}
        </code>
      );
    }
    return part;
  });
}

export default function DocsPage() {
  const router = inject(ROUTER_TOKEN);
  const route = router.current.value;
  const { t } = inject(I18N_TOKEN);

  const slug = route.params?.slug;
  const matched = slug ? findDocBySlug(slug) : DOC_ARTICLES[0];
  if (!matched) {
    return <NotFoundPage />;
  }
  const article = matched;
  const currentIndex = DOC_ARTICLES.findIndex((d) => d.slug === article.slug);
  const prevDoc = currentIndex > 0 ? DOC_ARTICLES[currentIndex - 1] : null;
  const nextDoc = currentIndex >= 0 && currentIndex < DOC_ARTICLES.length - 1 ? DOC_ARTICLES[currentIndex + 1] : null;

  const jumpToSection = (sectionId: string, ev: Event) => {
    if (typeof ev.preventDefault === 'function') ev.preventDefault();
    if (typeof document !== 'undefined') {
      const target = document.getElementById(sectionId);
      if (target && typeof target.scrollIntoView === 'function') {
        target.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }
    }
  };

  const apiColumns = [
    {
      key: 'api',
      label: 'API / Symbol',
      render: (row: { api: string }) => <code class="nw-inline-code">{row.api}</code>,
    },
    {
      key: 'signature',
      label: 'Signature / Flags',
      render: (row: { signature: string }) => <span class="nw-mono nw-muted">{row.signature}</span>,
    },
    {
      key: 'notes',
      label: 'Behavior',
    },
  ];

  return (
    <div class="nw-container nw-docs-shell">
      {/* Mobile Guide Selector */}
      <div class="nw-docs-mobile-nav">
        <label class="nw-eyebrow-sm" for="nw-mobile-doc-select">
          {t('DOCS.MOBILE_SELECT')}
        </label>
        <RcSelect
          id="nw-mobile-doc-select"
          size="sm"
          value={article.slug}
          options={DOC_ARTICLES.map((d) => ({
            value: d.slug,
            label: `${d.category} · ${d.title}`,
          }))}
          onChange={(val: string) => {
            router.push(`/docs/${val}`);
          }}
        />
      </div>

      <div class="nw-docs-grid">
        {/* ── Left Sticky Sidebar ────────────────────────────────────────── */}
        <aside class="nw-docs-sidebar" aria-label={t('DOCS.SIDEBAR_LABEL')}>
          <div class="nw-docs-sidebar-sticky">
            {DOC_CATEGORIES.map((category) => {
              const items = DOC_ARTICLES.filter((a) => a.category === category);
              return (
                <div key={category} class="nw-sidebar-group">
                  <div class="nw-sidebar-heading">{category}</div>
                  <nav class="nw-sidebar-links">
                    {items.map((item) => {
                      const isActive = item.slug === article.slug;
                      return (
                        <Link
                          key={item.slug}
                          to={`/docs/${item.slug}`}
                          class={isActive ? 'nw-sidebar-link nw-sidebar-link--active' : 'nw-sidebar-link'}
                          aria-current={isActive ? 'page' : undefined}
                        >
                          <RcIcon name={item.icon} size="15px" status={isActive ? 'primary' : 'secondary'} />
                          <span>{item.title}</span>
                        </Link>
                      );
                    })}
                  </nav>
                </div>
              );
            })}
          </div>
        </aside>

        {/* ── Center Documentation Article ───────────────────────────────── */}
        <article class="nw-docs-content">
          <div class="nw-docs-breadcrumb">
            <Link to="/docs" class="nw-breadcrumb-link">{t('DOCS.TITLE')}</Link>
            <span aria-hidden="true">/</span>
            <span>{article.category}</span>
          </div>

          <header class="nw-docs-header">
            <div class="nw-row">
              <RcBadge status="primary" variant="outline" size="sm">{article.badge}</RcBadge>
              <RcBadge status="success" variant="outline" size="sm">0 deps</RcBadge>
            </div>
            <h1 class="nw-docs-title">{article.title}</h1>
            <p class="nw-docs-lead">{article.summary}</p>
          </header>

          <div class="nw-docs-sections">
            {article.sections.map((section) => (
              <section key={section.id} id={section.id} class="nw-doc-section">
                <h2 class="nw-doc-h2">
                  <a
                    href={`#${section.id}`}
                    class="nw-anchor-link"
                    onClick={(ev: Event) => jumpToSection(section.id, ev)}
                  >
                    {section.heading}
                  </a>
                </h2>

                {section.paragraphs.map((para, idx) => (
                  <p key={idx} class="nw-doc-p">{renderInlineCode(para)}</p>
                ))}

                {section.callout ? (
                  <RcAlert status={section.callout.status} title={section.callout.title}>
                    {renderInlineCode(section.callout.body)}
                  </RcAlert>
                ) : null}

                {section.apiTable && section.apiTable.length > 0 ? (
                  <RcTable columns={apiColumns} rows={section.apiTable} rowKey="api" />
                ) : null}

                {section.code ? (
                  <CodeBlock
                    title={section.code.title}
                    language={section.code.language}
                    code={section.code.source}
                  />
                ) : null}

                {section.demoId ? (
                  <div class="nw-doc-demo-wrap">
                    <div class="nw-doc-demo-badge">
                      <RcBadge status="primary" size="sm">{t('DOCS.LIVE_DEMO_BADGE')}</RcBadge>
                    </div>
                    <DocEmbeddedDemo demoId={section.demoId} />
                  </div>
                ) : null}
              </section>
            ))}
          </div>

          {/* ── Prev / Next Guide Footer ─────────────────────────────────── */}
          <nav class="nw-doc-pager" aria-label="Guide pagination">
            {prevDoc ? (
              <Link to={`/docs/${prevDoc.slug}`} class="nw-doc-pager-card">
                <span class="nw-doc-pager-dir">← {t('DOCS.PREV_GUIDE')}</span>
                <span class="nw-doc-pager-title">{prevDoc.title}</span>
              </Link>
            ) : (
              <div />
            )}

            {nextDoc ? (
              <Link to={`/docs/${nextDoc.slug}`} class="nw-doc-pager-card nw-doc-pager-card--next">
                <span class="nw-doc-pager-dir">{t('DOCS.NEXT_GUIDE')} →</span>
                <span class="nw-doc-pager-title">{nextDoc.title}</span>
              </Link>
            ) : (
              <div />
            )}
          </nav>
        </article>

        {/* ── Right Sticky "On this page" TOC ────────────────────────────── */}
        <aside class="nw-docs-toc" aria-label={t('DOCS.TOC_TITLE')}>
          <div class="nw-docs-toc-sticky">
            <div class="nw-toc-title">{t('DOCS.TOC_TITLE')}</div>
            <ul class="nw-toc-list">
              {article.sections.map((sec) => (
                <li key={sec.id}>
                  <a
                    href={`#${sec.id}`}
                    class="nw-toc-link"
                    onClick={(ev: Event) => jumpToSection(sec.id, ev)}
                  >
                    {sec.heading}
                  </a>
                </li>
              ))}
            </ul>

            <div class="nw-toc-actions">
              {article.playgroundTab ? (
                <LinkButton to={`/playground?tab=${article.playgroundTab}`} variant="outline" status="primary" size="sm">
                  <RcIcon name="zap" size="14px" />
                  <span>{t('DOCS.OPEN_PLAYGROUND')}</span>
                </LinkButton>
              ) : null}
              <LinkButton to="/components" variant="ghost" status="secondary" size="sm">
                <RcIcon name="cube" size="14px" />
                <span>{t('DOCS.OPEN_COMPONENTS')}</span>
              </LinkButton>
            </div>
          </div>
        </aside>
      </div>
    </div>
  );
}
