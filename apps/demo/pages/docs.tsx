import { Component, Signal, Effect, inject, signal } from '@nulweld/web';
import type { Signal as SignalState } from '@nulweld/web';
import { Link, ROUTER_TOKEN } from '@nulweld/router';
import { I18N_TOKEN } from '@nulweld/i18n';
import {
  NcAlert,
  NcBadge,
  NcButton,
  NcIcon,
  NcSelect,
  NcTable,
  TOAST_TOKEN,
} from '@nulweld/components';
import { CodeBlock } from '../components/code-block.tsx';
import { LinkButton } from '../components/link-button.tsx';
import { DocEmbeddedDemo } from '../components/live-demos.tsx';
import { ReadingProgressBar } from '../components/motion.tsx';
import {
  GitHubIcon,
  NpmIcon,
  GITHUB_REPO_URL,
  NPM_PACKAGE_URL,
  getNpmPackageUrl,
} from '../components/github-icon.tsx';
import { DOC_ARTICLES, DOC_CATEGORIES, findDocBySlug } from '../data/docs.ts';
import type { DocArticle, DocSection } from '../data/docs.ts';
import { NotFoundPage } from './not-found.tsx';

/**
 * Linear-time pure-VNode scanner for inline markdown (`code` and **bold**,
 * including nested `code` inside **bold**). Never uses innerHTML and never
 * splits `**` inside backtick code spans or literal path globs (`apps/**\/*`).
 */
function renderInlineNodes(text: string, allowBold: boolean, keyPrefix: string): any[] {
  const out: any[] = [];
  let buf = '';
  let i = 0;
  let k = 0;

  const flush = () => {
    if (buf.length > 0) {
      out.push(buf);
      buf = '';
    }
  };

  while (i < text.length) {
    if (text[i] === '`') {
      const end = text.indexOf('`', i + 1);
      if (end > i + 1) {
        flush();
        out.push(
          <code key={`${keyPrefix}c${k++}`} class="nw-inline-code">
            {text.slice(i + 1, end)}
          </code>,
        );
        i = end + 1;
        continue;
      }
      if (end === i + 1) {
        buf += '``';
        i += 2;
        continue;
      }
    }

    if (allowBold && text[i] === '*' && text[i + 1] === '*') {
      const nextCh = text[i + 2];
      if (nextCh && nextCh !== ' ' && nextCh !== '\t' && nextCh !== '*' && nextCh !== '/') {
        let j = i + 2;
        let closeIdx = -1;
        while (j < text.length) {
          if (text[j] === '`') {
            const codeEnd = text.indexOf('`', j + 1);
            if (codeEnd > j + 1) {
              j = codeEnd + 1;
              continue;
            }
          }
          if (text[j] === '*' && text[j + 1] === '*') {
            const prevCh = text[j - 1];
            if (j > i + 2 && prevCh !== ' ' && prevCh !== '\t') {
              closeIdx = j;
              break;
            }
          }
          j++;
        }

        if (closeIdx !== -1) {
          flush();
          const strongKey = `${keyPrefix}b${k++}`;
          out.push(
            <strong key={strongKey}>
              {renderInlineNodes(text.slice(i + 2, closeIdx), false, `${strongKey}-`)}
            </strong>,
          );
          i = closeIdx + 2;
          continue;
        }
      }
    }

    buf += text[i];
    i++;
  }

  flush();
  return out;
}

/**
 * Pure VNode inline-markdown renderer: converts `` `code` `` into
 * `<code class="nw-inline-code">` and `**bold**` (including nested `` `code` ``)
 * into `<strong>` elements with zero raw HTML parsing.
 */
export function renderInlineMarkdown(text: string) {
  if (!text.includes('`') && !text.includes('**')) return text;
  return renderInlineNodes(text, true, '');
}

/** Backwards-compatible alias for pure VNode inline markdown rendering. */
export const renderInlineCode = renderInlineMarkdown;

const READING_MINUTES_CACHE = new WeakMap<DocArticle, number>();

function estimateReadingMinutes(article: DocArticle): number {
  const cached = READING_MINUTES_CACHE.get(article);
  if (cached !== undefined) return cached;
  let words = article.summary.split(/\s+/).filter(Boolean).length;
  for (const sec of article.sections) {
    words += sec.heading.split(/\s+/).length;
    for (const p of sec.paragraphs) words += p.split(/\s+/).filter(Boolean).length;
    if (sec.callout) words += sec.callout.body.split(/\s+/).filter(Boolean).length;
    if (sec.code) words += Math.round(sec.code.source.split('\n').length * 2.5);
  }
  const mins = Math.max(2, Math.round(words / 210));
  READING_MINUTES_CACHE.set(article, mins);
  return mins;
}

const DOC_API_COLUMNS = [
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

function serializeArticleToMarkdown(article: DocArticle): string {
  const lines: string[] = [
    `# ${article.title}`,
    '',
    `> ${article.summary}`,
    '',
  ];
  for (const sec of article.sections) {
    lines.push(`## ${sec.heading}`, '');
    for (const p of sec.paragraphs) lines.push(p, '');
    if (sec.callout) {
      lines.push(`> **${sec.callout.title}:** ${sec.callout.body}`, '');
    }
    if (sec.apiTable && sec.apiTable.length > 0) {
      lines.push('| API / Symbol | Signature / Flags | Behavior |', '| --- | --- | --- |');
      for (const row of sec.apiTable) {
        lines.push(`| \`${row.api}\` | \`${row.signature}\` | ${row.notes} |`);
      }
      lines.push('');
    }
    if (sec.code) {
      lines.push(`\`\`\`${sec.code.language}`, sec.code.source, '```', '');
    }
  }
  return lines.join('\n');
}

const SCROLL_INTERRUPT_KEYS = new Set([
  'ArrowUp',
  'ArrowDown',
  'PageUp',
  'PageDown',
  'Home',
  'End',
  ' ',
]);

const DOC_NPM_PACKAGE_MAP: Readonly<Record<string, string>> = {
  'workspace-monorepo': '@nulweld/cli',
  'shared-libs-boundaries': '@nulweld/cli',
  'core-signals': '@nulweld/web',
  'frontend-di-plugins': '@nulweld/web',
  'router-i18n-http': '@nulweld/router',
  'ui-design-system': '@nulweld/components',
  'server-kernel': '@nulweld/server',
  'backend-services-di': '@nulweld/server',
  'middleware-guards-pipeline': '@nulweld/server',
  'auth-security-realtime': '@nulweld/server',
  'orm-database': '@nulweld/orm',
  'schema-validation': '@nulweld/schema',
  'devtools-admin': '@nulweld/devtools',
  'cli-deployment': '@nulweld/cli',
  'ai-mcp-workflows': '@nulweld/cli',
};

interface DocsTocProps {
  readonly sections: readonly DocSection[];
  readonly activeId: SignalState<string>;
  readonly playgroundTab?: string;
  readonly articleSlug: string;
  readonly onSelect: (sectionId: string, ev: Event) => void;
}

/**
 * Isolated right-hand "On this page" TOC so scroll-spy active section updates
 * re-render only the TOC links instead of re-diffing the entire article body.
 */
@Component()
class DocsToc extends Component<DocsTocProps> {
  private readonly i18n = inject(I18N_TOKEN);

  render() {
    const { t } = this.i18n;
    const { sections, activeId, playgroundTab, articleSlug, onSelect } = this.props;
    const npmPkg = DOC_NPM_PACKAGE_MAP[articleSlug];
    const npmHref = npmPkg ? getNpmPackageUrl(npmPkg) : NPM_PACKAGE_URL;
    const rawActive = activeId.value;
    const currentActiveId =
      rawActive && sections.some((s) => s.id === rawActive)
        ? rawActive
        : sections[0]?.id || '';

    return (
      <aside class="nw-docs-toc" aria-label={t('DOCS.TOC_TITLE')}>
        <div class="nw-docs-toc-sticky">
          <div class="nw-toc-title">{t('DOCS.TOC_TITLE')}</div>
          <ul class="nw-toc-list">
            {sections.map((sec) => {
              const isSecActive = sec.id === currentActiveId;
              return (
                <li key={sec.id}>
                  <a
                    href={`#${sec.id}`}
                    class={isSecActive ? 'nw-toc-link nw-toc-link--active' : 'nw-toc-link'}
                    aria-current={isSecActive ? 'location' : undefined}
                    onClick={(ev: Event) => onSelect(sec.id, ev)}
                  >
                    {sec.heading}
                  </a>
                </li>
              );
            })}
          </ul>

          <div class="nw-toc-actions">
            {playgroundTab ? (
              <LinkButton to={`/playground?tab=${playgroundTab}`} variant="outline" status="primary" size="sm">
                <NcIcon name="zap" size="14px" />
                <span>{t('DOCS.OPEN_PLAYGROUND')}</span>
              </LinkButton>
            ) : null}
            <LinkButton to="/components" variant="ghost" status="secondary" size="sm">
              <NcIcon name="cube" size="14px" />
              <span>{t('DOCS.OPEN_COMPONENTS')}</span>
            </LinkButton>
            <a
              href={GITHUB_REPO_URL}
              target="_blank"
              rel="noopener noreferrer"
              class="nw-toc-github-link"
            >
              <GitHubIcon size={14} />
              <span>{t('DOCS.STAR_ON_GITHUB')}</span>
              <NcIcon name="star" size="13px" status="warning" />
            </a>
            <a
              href={npmHref}
              target="_blank"
              rel="noopener noreferrer"
              class="nw-toc-npm-link"
              aria-label={npmPkg ? `${t('DOCS.VIEW_ON_NPM')}: ${npmPkg}` : t('DOCS.VIEW_ON_NPM')}
            >
              <NpmIcon size={14} />
              <span>{npmPkg ? `npm · ${npmPkg}` : t('DOCS.VIEW_ON_NPM')}</span>
            </a>
          </div>
        </div>
      </aside>
    );
  }
}

@Component()
export class DocsPage extends Component {
  private readonly router = inject(ROUTER_TOKEN);
  private readonly i18n = inject(I18N_TOKEN);
  private readonly toast = inject(TOAST_TOKEN, { optional: true });

  private readonly activeSectionId = signal<string>('');
  @Signal() copiedMarkdown: boolean = false;

  private removeScrollSpy: (() => void) | null = null;
  private observedSlug: string = '';
  private scrollLockTargetId: string | null = null;
  private scrollLockTimer: ReturnType<typeof setTimeout> | null = null;
  private scrollRafId: number | null = null;
  private mdTimer: ReturnType<typeof setTimeout> | null = null;

  private clearScrollLock() {
    this.scrollLockTargetId = null;
    if (this.scrollLockTimer !== null) {
      clearTimeout(this.scrollLockTimer);
      this.scrollLockTimer = null;
    }
  }

  private armScrollLock(sectionId: string, timeoutMs = 800) {
    this.scrollLockTargetId = sectionId;
    if (this.scrollLockTimer !== null) {
      clearTimeout(this.scrollLockTimer);
    }
    this.scrollLockTimer = setTimeout(() => {
      this.scrollLockTargetId = null;
      this.scrollLockTimer = null;
    }, timeoutMs);
  }

  @Effect()
  resetActiveSectionOnSlugChange() {
    const slug = this.router.current.value.params?.slug || DOC_ARTICLES[0]?.slug || '';
    const article = slug ? findDocBySlug(slug) : DOC_ARTICLES[0];
    this.clearScrollLock();
    if (article && article.sections.length > 0) {
      const hashId = (this.router.current.value.hash || '').replace(/^#/, '');
      const hasHash = hashId && article.sections.some((s) => s.id === hashId);
      this.activeSectionId.value = hasHash ? hashId : article.sections[0].id;
    }
  }

  private detachScrollSpy() {
    if (this.removeScrollSpy) {
      this.removeScrollSpy();
      this.removeScrollSpy = null;
    }
    if (this.scrollRafId !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(this.scrollRafId);
      this.scrollRafId = null;
    }
  }

  private bindScrollSpy() {
    if (typeof window === 'undefined' || typeof document === 'undefined' || typeof window.addEventListener !== 'function') {
      return;
    }
    const slug = this.router.current.peek().params?.slug || DOC_ARTICLES[0]?.slug || '';
    if (slug === this.observedSlug && this.removeScrollSpy) return;

    this.detachScrollSpy();

    const article = slug ? findDocBySlug(slug) : DOC_ARTICLES[0];
    if (!article || article.sections.length === 0) return;
    this.observedSlug = slug;

    const sectionIds = article.sections.map((s) => s.id);
    let cachedEls: HTMLElement[] | null = null;

    const resolveSectionEls = (): HTMLElement[] => {
      if (cachedEls && cachedEls.length > 0 && cachedEls.every((el) => el.isConnected !== false)) {
        return cachedEls;
      }
      cachedEls = sectionIds
        .map((id) => document.getElementById(id))
        .filter((el): el is HTMLElement => Boolean(el && typeof el.getBoundingClientRect === 'function'));
      return cachedEls;
    };

    const updateFromScroll = () => {
      this.scrollRafId = null;
      if (this.scrollLockTargetId !== null) return;

      const sectionEls = resolveSectionEls();
      if (sectionEls.length === 0) return;

      const docEl = document.documentElement;
      const scrollY = window.scrollY || 0;
      const viewportH = window.innerHeight || 900;
      const scrollH = docEl?.scrollHeight || 0;
      const atBottom = scrollY > 0 && scrollH > 0 && scrollY + viewportH >= scrollH - 16;

      let nextId = sectionEls[0].id;
      if (atBottom) {
        for (let i = sectionEls.length - 1; i >= 0; i--) {
          if (sectionEls[i].getBoundingClientRect().top < viewportH) {
            nextId = sectionEls[i].id;
            break;
          }
        }
      } else {
        const activationOffset = 128;
        for (let i = 0; i < sectionEls.length; i++) {
          if (sectionEls[i].getBoundingClientRect().top <= activationOffset) {
            nextId = sectionEls[i].id;
          } else {
            break;
          }
        }
      }

      if (nextId && this.activeSectionId.peek() !== nextId) {
        this.activeSectionId.value = nextId;
      }
    };

    const onScroll = () => {
      if (this.scrollLockTargetId !== null) {
        // Keep scroll-spy paused while smooth scroll is in motion; unlock shortly after scroll settles.
        this.armScrollLock(this.scrollLockTargetId, 140);
        return;
      }
      if (this.scrollRafId !== null) return;
      if (typeof requestAnimationFrame === 'function') {
        this.scrollRafId = requestAnimationFrame(updateFromScroll);
      } else {
        updateFromScroll();
      }
    };

    const onScrollEnd = () => {
      if (this.scrollLockTargetId !== null) {
        this.clearScrollLock();
      }
    };

    const onUserInterrupt = () => {
      if (this.scrollLockTargetId !== null) {
        this.clearScrollLock();
      }
    };

    const onKeyInterrupt = (ev: Event) => {
      const key = (ev as KeyboardEvent)?.key;
      if (this.scrollLockTargetId !== null && key && SCROLL_INTERRUPT_KEYS.has(key)) {
        this.clearScrollLock();
      }
    };

    window.addEventListener('scroll', onScroll, { passive: true });
    window.addEventListener('scrollend', onScrollEnd, { passive: true });
    window.addEventListener('resize', onScroll, { passive: true });
    window.addEventListener('wheel', onUserInterrupt, { passive: true });
    window.addEventListener('touchstart', onUserInterrupt, { passive: true });
    window.addEventListener('keydown', onKeyInterrupt);

    this.removeScrollSpy = () => {
      if (typeof window.removeEventListener === 'function') {
        window.removeEventListener('scroll', onScroll);
        window.removeEventListener('scrollend', onScrollEnd);
        window.removeEventListener('resize', onScroll);
        window.removeEventListener('wheel', onUserInterrupt);
        window.removeEventListener('touchstart', onUserInterrupt);
        window.removeEventListener('keydown', onKeyInterrupt);
      }
    };
  }

  afterViewInit() {
    this.bindScrollSpy();
  }

  afterViewChecked() {
    this.bindScrollSpy();
  }

  onDestroy() {
    this.clearScrollLock();
    this.detachScrollSpy();
    if (this.mdTimer !== null) {
      clearTimeout(this.mdTimer);
      this.mdTimer = null;
    }
  }

  private copyArticleMarkdown = (article: DocArticle) => {
    const md = serializeArticleToMarkdown(article);
    if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      navigator.clipboard.writeText(md).catch(() => {});
    }
    this.copiedMarkdown = true;
    this.toast?.show({
      title: this.i18n.t('DOCS.COPIED_FOR_AI'),
      message: `${article.title}.md`,
      status: 'success',
      durationMs: 2000,
    });
    if (this.mdTimer !== null) clearTimeout(this.mdTimer);
    this.mdTimer = setTimeout(() => {
      this.copiedMarkdown = false;
      this.mdTimer = null;
    }, 2000);
  };

  private jumpToSection = (sectionId: string, ev: Event, copyLink = false) => {
    if (typeof ev.preventDefault === 'function') ev.preventDefault();
    this.activeSectionId.value = sectionId;
    this.armScrollLock(sectionId, 800);
    if (typeof document !== 'undefined') {
      const target = document.getElementById(sectionId);
      if (target && typeof target.scrollIntoView === 'function') {
        target.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }
    }
    if (typeof window !== 'undefined' && window.history && typeof window.history.replaceState === 'function') {
      try {
        window.history.replaceState(null, '', `#${sectionId}`);
      } catch {}
    }
    if (copyLink && typeof window !== 'undefined' && typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      const href = `${window.location.origin}${window.location.pathname}#${sectionId}`;
      navigator.clipboard.writeText(href).catch(() => {});
      this.toast?.show({
        title: this.i18n.t('DOCS.LINK_COPIED'),
        message: `#${sectionId}`,
        status: 'info',
        durationMs: 1600,
      });
    }
  };

  render() {
    const route = this.router.current.value;
    const { t } = this.i18n;

    const slug = route.params?.slug;
    const matched = slug ? findDocBySlug(slug) : DOC_ARTICLES[0];
    if (!matched) {
      return <NotFoundPage />;
    }
    const article = matched;
    const currentIndex = DOC_ARTICLES.findIndex((d) => d.slug === article.slug);
    const prevDoc = currentIndex > 0 ? DOC_ARTICLES[currentIndex - 1] : null;
    const nextDoc = currentIndex >= 0 && currentIndex < DOC_ARTICLES.length - 1 ? DOC_ARTICLES[currentIndex + 1] : null;
    const readMins = estimateReadingMinutes(article);

    return (
      <div class="nw-docs-page-wrap">
        <ReadingProgressBar />

        <div class="nw-container nw-docs-shell">
          {/* Mobile Guide Selector */}
          <div class="nw-docs-mobile-nav">
            <span id="nw-mobile-doc-select-label" class="nw-eyebrow-sm">
              {t('DOCS.MOBILE_SELECT')}
            </span>
            <NcSelect
              id="nw-mobile-doc-select"
              aria-labelledby="nw-mobile-doc-select-label"
              size="sm"
              value={article.slug}
              options={DOC_ARTICLES.map((d) => ({
                value: d.slug,
                label: `${d.category} · ${d.title}`,
              }))}
              onChange={(val: string) => {
                this.router.push(`/docs/${val}`);
              }}
            />
          </div>

          <div class="nw-docs-grid">
            {/* ── Left Sticky Sidebar ──────────────────────────────────────── */}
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
                              <NcIcon name={item.icon} size="15px" status={isActive ? 'primary' : 'secondary'} />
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

            {/* ── Center Documentation Article ─────────────────────────────── */}
            <article class="nw-docs-content">
              <div class="nw-docs-top-bar">
                <div class="nw-docs-breadcrumb">
                  <Link to="/docs/getting-started" class="nw-breadcrumb-link">{t('DOCS.TITLE')}</Link>
                  <span aria-hidden="true">/</span>
                  <span>{article.category}</span>
                </div>

                <div class="nw-docs-meta-actions">
                  <span class="nw-reading-time">
                    <NcIcon name="book" size="13px" status="secondary" />
                    <span>{readMins} {t('DOCS.MIN_READ')}</span>
                  </span>
                  <NcButton
                    variant="outline"
                    status={this.copiedMarkdown ? 'success' : 'secondary'}
                    size="sm"
                    onClick={() => this.copyArticleMarkdown(article)}
                  >
                    <NcIcon name={this.copiedMarkdown ? 'checkmark' : 'copy'} size="13px" />
                    <span>{this.copiedMarkdown ? t('DOCS.COPIED_FOR_AI') : t('DOCS.COPY_FOR_AI')}</span>
                  </NcButton>
                  <a href="/llms.txt" class="nw-llms-pill">
                    <NcIcon name="file-text" size="13px" status="primary" />
                    <span>{t('DOCS.VIEW_LLMS')}</span>
                  </a>
                </div>
              </div>

              <header class="nw-docs-header">
                <div class="nw-row">
                  <NcBadge status="primary" variant="outline" size="sm">{article.badge}</NcBadge>
                  <NcBadge status="success" variant="outline" size="sm">0 deps</NcBadge>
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
                        onClick={(ev: Event) => this.jumpToSection(section.id, ev, true)}
                      >
                        <span>{section.heading}</span>
                        <span class="nw-anchor-hash" aria-hidden="true">#</span>
                      </a>
                    </h2>

                    {section.paragraphs.map((para, idx) => (
                      <p key={idx} class="nw-doc-p">{renderInlineMarkdown(para)}</p>
                    ))}

                    {section.callout ? (
                      <NcAlert status={section.callout.status} title={section.callout.title}>
                        {renderInlineMarkdown(section.callout.body)}
                      </NcAlert>
                    ) : null}

                    {section.apiTable && section.apiTable.length > 0 ? (
                      <div class="nw-doc-table-wrap">
                        <NcTable columns={DOC_API_COLUMNS} rows={section.apiTable} rowKey="api" />
                      </div>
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
                          <NcBadge status="primary" size="sm">{t('DOCS.LIVE_DEMO_BADGE')}</NcBadge>
                        </div>
                        <DocEmbeddedDemo demoId={section.demoId} />
                      </div>
                    ) : null}
                  </section>
                ))}
              </div>

              {/* ── Prev / Next Guide Footer ───────────────────────────────── */}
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

            {/* ── Right Sticky "On this page" TOC with Live Scroll-Spy ──────── */}
            <DocsToc
              sections={article.sections}
              activeId={this.activeSectionId}
              playgroundTab={article.playgroundTab}
              articleSlug={article.slug}
              onSelect={(id, ev) => this.jumpToSection(id, ev, false)}
            />
          </div>
        </div>
      </div>
    );
  }
}

export default DocsPage;
