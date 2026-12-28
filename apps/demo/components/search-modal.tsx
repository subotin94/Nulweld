import { Component, Effect, createToken, inject, signal } from '@nulweld/web';
import type { Signal as SignalState } from '@nulweld/web';
import { ROUTER_TOKEN } from '@nulweld/router';
import { I18N_TOKEN } from '@nulweld/i18n';
import { NcBadge, NcIcon, THEME_TOKEN } from '@nulweld/components';
import { DOC_ARTICLES } from '../data/docs.ts';
import { COMPONENTS_CATALOG } from '../data/components-catalog.ts';
import { NULWELD_PACKAGES } from '../data/packages.ts';
import { GITHUB_REPO_URL, NPM_PACKAGE_URL } from './github-icon.tsx';

export interface SearchService {
  readonly open: SignalState<boolean>;
  readonly query: SignalState<string>;
  readonly activeIdx: SignalState<number>;
  openSearch: () => void;
  closeSearch: (options?: { restoreFocus?: boolean }) => void;
  toggleSearch: () => void;
}

export const SEARCH_TOKEN = createToken<SearchService>('nulweld.demo.search');

export function createSearchService(): SearchService {
  const open = signal(false);
  const query = signal('');
  const activeIdx = signal(0);
  let previousActiveEl: HTMLElement | null = null;

  const openSearch = () => {
    if (!open.peek() && typeof document !== 'undefined') {
      const current = document.activeElement as HTMLElement | null;
      previousActiveEl = current && current !== document.body ? current : null;
    }
    activeIdx.value = 0;
    open.value = true;
  };

  const closeSearch = (options?: { restoreFocus?: boolean }) => {
    const wasOpen = open.peek();
    const restoreTarget = previousActiveEl;
    previousActiveEl = null;
    open.value = false;
    query.value = '';
    activeIdx.value = 0;
    const shouldRestore = options?.restoreFocus !== false;
    if (wasOpen && shouldRestore && restoreTarget && typeof restoreTarget.focus === 'function') {
      const stillAttached =
        typeof document === 'undefined' ||
        !document.documentElement ||
        typeof document.documentElement.contains !== 'function' ||
        document.documentElement.contains(restoreTarget);
      if (stillAttached) {
        restoreTarget.focus();
      }
    }
  };

  const toggleSearch = () => {
    if (open.peek()) {
      closeSearch();
    } else {
      openSearch();
    }
  };

  return {
    open,
    query,
    activeIdx,
    openSearch,
    closeSearch,
    toggleSearch,
  };
}

export interface SearchEntry {
  readonly id: string;
  readonly group: 'Docs' | 'Components' | 'Playground' | 'Packages' | 'Action';
  readonly title: string;
  readonly subtitle: string;
  readonly to: string;
  readonly icon: string;
  readonly badge?: string;
  readonly keywords: string;
  readonly action?: 'toggle-theme' | 'open-llms' | 'open-github' | 'open-npm';
}

const PLAYGROUND_ENTRIES: readonly SearchEntry[] = [
  {
    id: 'lab-signals',
    group: 'Playground',
    title: 'Signals DAG Visualizer',
    subtitle: 'Interactive signal(), computed(), effect() & batch() dependency graph',
    to: '/playground?tab=signals',
    icon: 'zap',
    badge: 'Lab',
    keywords: 'signals computed effect batch dag visualizer reactivity',
  },
  {
    id: 'lab-schema',
    group: 'Playground',
    title: 'Schema & DTO Validator',
    subtitle: 'Live @nulweld/schema plainToInstance, validate & JSON Schema lab',
    to: '/playground?tab=schema',
    icon: 'shield',
    badge: 'Lab',
    keywords: 'schema dto validator class-validator json schema standard schema',
  },
  {
    id: 'lab-pipeline',
    group: 'Playground',
    title: 'Request Pipeline & Custom Guards Simulator',
    subtitle: 'Test Middleware, AuthGuard, TenantHeaderGuard, FeatureFlagGuard, Interceptors, Pipes & RFC 9457 live',
    to: '/playground?tab=pipeline',
    icon: 'server',
    badge: 'Lab',
    keywords: 'middleware guards custom guard rbac interceptors pipes filters rfc9457 pipeline simulator',
  },
  {
    id: 'lab-tokens',
    group: 'Playground',
    title: '775-Token Theme Explorer',
    subtitle: 'Search, filter & copy all 775 @nulweld/styles Fluent CSS custom properties',
    to: '/playground?tab=tokens',
    icon: 'palette',
    badge: '775 Tokens',
    keywords: 'tokens theme fluent css variables dark light swatches color spacing',
  },
  {
    id: 'lab-arch',
    group: 'Playground',
    title: '12-Package & Workspace Boundaries Lab',
    subtitle: 'Interactive 12-package dependency graph plus live apps/ + libs/ shared-library boundary checker',
    to: '/playground?tab=architecture',
    icon: 'layers',
    badge: 'Workspace',
    keywords: 'architecture packages workspace shared libs importpath monorepo dependency graph browser node boundaries',
  },
];

const ACTION_ENTRIES: readonly SearchEntry[] = [
  {
    id: 'action-toggle-theme',
    group: 'Action',
    title: 'Toggle Dark / Light Theme',
    subtitle: 'Switch between Nulweld Dark Editorial and Fluent Light themes',
    to: '#',
    icon: 'moon',
    badge: 'Action',
    keywords: 'theme dark light toggle mode appearance switch',
    action: 'toggle-theme',
  },
  {
    id: 'action-open-github',
    group: 'Action',
    title: 'Star Nulweld on GitHub',
    subtitle: 'Open github.com/subotin94/Nulweld — source code, releases, and issues',
    to: GITHUB_REPO_URL,
    icon: 'star',
    badge: 'GitHub',
    keywords: 'github repo repository star open source issues mit code',
    action: 'open-github',
  },
  {
    id: 'action-open-npm',
    group: 'Action',
    title: 'View Nulweld on npm',
    subtitle: 'Open npmjs.com/package/nulweld — CLI & all 12 zero-dep @nulweld/* packages',
    to: NPM_PACKAGE_URL,
    icon: 'cube',
    badge: 'npm',
    keywords: 'npm npmjs package registry install npx create-nulweld @nulweld',
    action: 'open-npm',
  },
  {
    id: 'action-open-llms',
    group: 'Action',
    title: 'Open llms.txt AI Context Index',
    subtitle: 'Machine-readable Nulweld documentation map for AI coding agents',
    to: '/llms.txt',
    icon: 'file-text',
    badge: 'AI',
    keywords: 'llms txt ai agent context mcp markdown docs',
    action: 'open-llms',
  },
];

function stripInlineSegment(text: string, allowBold: boolean): string {
  let out = '';
  let i = 0;

  while (i < text.length) {
    if (text[i] === '`') {
      const end = text.indexOf('`', i + 1);
      if (end > i + 1) {
        out += text.slice(i + 1, end);
        i = end + 1;
        continue;
      }
      if (end === i + 1) {
        out += '``';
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
          out += stripInlineSegment(text.slice(i + 2, closeIdx), false);
          i = closeIdx + 2;
          continue;
        }
      }
    }

    out += text[i];
    i++;
  }

  return out;
}

export function stripInlineMarkdown(text: string): string {
  if (!text || (!text.includes('`') && !text.includes('**'))) return text;
  return stripInlineSegment(text, true);
}

/** Pure VNode substring highlighter (never uses innerHTML). */
function highlightMatch(text: string, rawQuery: string) {
  const q = rawQuery.trim().toLowerCase();
  if (!q) return text;
  const firstTerm = q.split(/\s+/)[0];
  if (!firstTerm) return text;
  const low = text.toLowerCase();
  const idx = low.indexOf(firstTerm);
  if (idx === -1) return text;
  return [
    text.slice(0, idx),
    <mark key="m" class="nw-search-mark">
      {text.slice(idx, idx + firstTerm.length)}
    </mark>,
    text.slice(idx + firstTerm.length),
  ];
}

function buildSearchIndex(): SearchEntry[] {
  const entries: SearchEntry[] = [];

  for (const doc of DOC_ARTICLES) {
    const cleanSummary = stripInlineMarkdown(doc.summary);
    entries.push({
      id: `doc-${doc.slug}`,
      group: 'Docs',
      title: doc.title,
      subtitle: cleanSummary,
      to: `/docs/${doc.slug}`,
      icon: doc.icon,
      badge: doc.category,
      keywords: `${doc.slug} ${doc.title} ${doc.category} ${doc.badge} ${cleanSummary}`.toLowerCase(),
    });
    for (const sec of doc.sections) {
      const cleanParagraphs = sec.paragraphs.map((p) => stripInlineMarkdown(p));
      const cleanSubtitle = cleanParagraphs[0] ?? cleanSummary;
      const paragraphKeywords = cleanParagraphs.join(' ');
      entries.push({
        id: `doc-${doc.slug}-${sec.id}`,
        group: 'Docs',
        title: `${doc.title} — ${sec.heading}`,
        subtitle: cleanSubtitle,
        to: `/docs/${doc.slug}#${sec.id}`,
        icon: 'file-text',
        badge: doc.title,
        keywords: `${doc.slug} ${sec.id} ${sec.heading} ${doc.title} ${paragraphKeywords}`.toLowerCase(),
      });
    }
  }

  for (const comp of COMPONENTS_CATALOG) {
    entries.push({
      id: `comp-${comp.slug}`,
      group: 'Components',
      title: `${comp.title} (${comp.symbol})`,
      subtitle: comp.summary,
      to: `/components/${comp.slug}`,
      icon: 'cube',
      badge: comp.isNew ? 'New' : comp.category,
      keywords: `${comp.slug} ${comp.symbol} ${comp.title} ${comp.category} ${comp.hostSelector} ${comp.summary}`.toLowerCase(),
    });
  }

  for (const lab of PLAYGROUND_ENTRIES) {
    entries.push(lab);
  }

  for (const pkg of NULWELD_PACKAGES) {
    entries.push({
      id: `pkg-${pkg.id}`,
      group: 'Packages',
      title: pkg.name,
      subtitle: pkg.summary,
      to: pkg.routeLink || `/docs/${pkg.docSlug}`,
      icon: pkg.icon,
      badge: pkg.runtime,
      keywords: `${pkg.id} ${pkg.name} ${pkg.layer} ${pkg.keyExports.join(' ')} ${pkg.summary}`.toLowerCase(),
    });
  }

  for (const act of ACTION_ENTRIES) {
    entries.push(act);
  }

  return entries;
}

export const SEARCH_INDEX: readonly SearchEntry[] = buildSearchIndex();

export function filterSearchEntries(rawQuery: string): SearchEntry[] {
  const q = rawQuery.trim().toLowerCase();
  if (!q) {
    return [
      ...SEARCH_INDEX.filter(
        (e) =>
          e.id === 'doc-getting-started' ||
          e.id === 'doc-workspace-monorepo' ||
          e.id === 'doc-shared-libs-boundaries' ||
          e.id === 'doc-server-kernel' ||
          e.id === 'doc-middleware-guards-pipeline',
      ),
      ...SEARCH_INDEX.filter(
        (e) => e.id === 'comp-drawer' || e.id === 'comp-popover' || e.id === 'comp-stepper' || e.id === 'comp-breadcrumb',
      ),
      ...PLAYGROUND_ENTRIES,
      ...ACTION_ENTRIES,
    ];
  }

  const terms = q.split(/\s+/).filter(Boolean);
  const scored: Array<{ entry: SearchEntry; score: number }> = [];

  for (const entry of SEARCH_INDEX) {
    const titleLow = entry.title.toLowerCase();
    const matchAll = terms.every((term) => titleLow.includes(term) || entry.keywords.includes(term));
    if (!matchAll) continue;
    let score = 0;
    if (titleLow.startsWith(q)) score += 100;
    else if (titleLow.includes(q)) score += 60;
    if (entry.group === 'Components') score += 10;
    if (entry.group === 'Docs' && !entry.to.includes('#')) score += 15;
    if (entry.group === 'Playground') score += 12;
    if (entry.group === 'Action') score += 8;
    scored.push({ entry, score });
  }

  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, 14).map((s) => s.entry);
}

const FOCUSABLE_MODAL_TAGS = new Set(['INPUT', 'BUTTON', 'SELECT', 'TEXTAREA']);

function collectFocusableElements(root: any, out: any[] = []): any[] {
  if (!root || !root.childNodes) return out;
  for (const child of root.childNodes) {
    if (child && child.nodeType === 1) {
      const tag = typeof child.tagName === 'string' ? child.tagName.toUpperCase() : '';
      const tabAttr = typeof child.getAttribute === 'function' ? child.getAttribute('tabindex') : null;
      const ariaDisabled = typeof child.getAttribute === 'function' ? child.getAttribute('aria-disabled') : null;
      const isDisabled = Boolean(child.disabled) || ariaDisabled === 'true';
      const isFocusable =
        !isDisabled &&
        tabAttr !== '-1' &&
        (FOCUSABLE_MODAL_TAGS.has(tag) ||
          (tag === 'A' && typeof child.hasAttribute === 'function' && child.hasAttribute('href')) ||
          (tabAttr !== null && tabAttr !== '' && Number(tabAttr) >= 0));
      if (isFocusable) {
        out.push(child);
      }
      collectFocusableElements(child, out);
    }
  }
  return out;
}

@Component()
export class SearchModal extends Component {
  private readonly search = inject(SEARCH_TOKEN);
  private readonly router = inject(ROUTER_TOKEN);
  private readonly i18n = inject(I18N_TOKEN);
  private readonly themeService = inject(THEME_TOKEN, { optional: true });

  private inputRef: { current: HTMLInputElement | null } = { current: null };
  private modalRef: { current: HTMLElement | null } = { current: null };
  private scrollTimer: ReturnType<typeof setTimeout> | null = null;
  private wasOpen: boolean = false;
  private destroyed: boolean = false;
  private lastRoutePath: string | null = null;
  private removeKeyListener: (() => void) | null = null;

  @Effect()
  closeOnRouteChange() {
    const fullPath = this.router.current.value.fullPath;
    if (this.lastRoutePath !== null && fullPath !== this.lastRoutePath && this.search.open.peek()) {
      this.search.closeSearch({ restoreFocus: false });
    }
    this.lastRoutePath = fullPath;
  }

  afterViewInit() {
    if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return;
    const onGlobalKey = (ev: KeyboardEvent) => {
      const key = (ev.key || '').toLowerCase();
      if ((ev.ctrlKey || ev.metaKey) && key === 'k') {
        if (typeof ev.preventDefault === 'function') ev.preventDefault();
        this.search.toggleSearch();
      } else if (key === 'escape' && this.search.open.peek()) {
        if (typeof ev.preventDefault === 'function') ev.preventDefault();
        this.search.closeSearch();
      }
    };
    window.addEventListener('keydown', onGlobalKey);
    this.removeKeyListener = () => {
      if (typeof window.removeEventListener === 'function') {
        window.removeEventListener('keydown', onGlobalKey);
      }
    };
  }

  afterViewChecked() {
    const isOpen = this.search.open.peek();
    if (isOpen && !this.wasOpen) {
      this.wasOpen = true;
      const el = this.inputRef.current;
      if (el && typeof el.focus === 'function') {
        el.focus();
      }
    } else if (!isOpen && this.wasOpen) {
      this.wasOpen = false;
    }
  }

  onDestroy() {
    this.destroyed = true;
    if (this.removeKeyListener) {
      this.removeKeyListener();
      this.removeKeyListener = null;
    }
    if (this.scrollTimer !== null) {
      clearTimeout(this.scrollTimer);
      this.scrollTimer = null;
    }
  }

  private scrollResultIntoView(entry: SearchEntry | undefined) {
    if (!entry || typeof document === 'undefined' || typeof document.getElementById !== 'function') return;
    const el = document.getElementById(`nw-sr-${entry.id}`);
    el?.scrollIntoView?.({ block: 'nearest' });
  }

  private selectEntry(entry: SearchEntry) {
    this.search.closeSearch({ restoreFocus: false });
    if (entry.action === 'toggle-theme') {
      this.themeService?.toggleTheme();
      return;
    }
    if (entry.action === 'open-github') {
      if (typeof window !== 'undefined') {
        if (typeof window.open === 'function') {
          window.open(GITHUB_REPO_URL, '_blank', 'noopener,noreferrer');
        } else if (window.location) {
          window.location.href = GITHUB_REPO_URL;
        }
      }
      return;
    }
    if (entry.action === 'open-npm') {
      if (typeof window !== 'undefined') {
        if (typeof window.open === 'function') {
          window.open(NPM_PACKAGE_URL, '_blank', 'noopener,noreferrer');
        } else if (window.location) {
          window.location.href = NPM_PACKAGE_URL;
        }
      }
      return;
    }
    if (entry.action === 'open-llms') {
      if (typeof window !== 'undefined' && window.location) {
        window.location.href = '/llms.txt';
      }
      return;
    }
    const [, hashPart] = entry.to.split('#');
    void Promise.resolve(this.router.push(entry.to))
      .then(() => {
        if (this.destroyed) return;
        if (hashPart && typeof document !== 'undefined') {
          if (this.scrollTimer !== null) {
            clearTimeout(this.scrollTimer);
          }
          this.scrollTimer = setTimeout(() => {
            this.scrollTimer = null;
            if (this.destroyed) return;
            const target = document.getElementById(hashPart);
            if (target && typeof target.scrollIntoView === 'function') {
              target.scrollIntoView({ behavior: 'smooth', block: 'start' });
            }
          }, 60);
        }
      })
      .catch(() => {});
  }

  render() {
    if (!this.search.open.value) return null;

    const { t } = this.i18n;
    const queryStr = this.search.query.value;
    const results = filterSearchEntries(queryStr);
    const activeIdx = this.search.activeIdx.value;
    const safeIdx = results.length > 0 ? Math.min(activeIdx, results.length - 1) : -1;

    const handleModalKeyDown = (ev: KeyboardEvent) => {
      const key = ev.key || '';
      if (key === 'Escape') {
        if (typeof ev.preventDefault === 'function') ev.preventDefault();
        this.search.closeSearch();
        return;
      }
      if (key === 'Tab') {
        const modalEl = this.modalRef.current;
        if (!modalEl) return;
        const focusables = collectFocusableElements(modalEl);
        if (focusables.length === 0) {
          if (typeof ev.preventDefault === 'function') ev.preventDefault();
          return;
        }
        const active = typeof document !== 'undefined' ? document.activeElement : null;
        const currentIdx = focusables.indexOf(active);
        if (ev.shiftKey) {
          if (currentIdx <= 0) {
            if (typeof ev.preventDefault === 'function') ev.preventDefault();
            focusables[focusables.length - 1]?.focus?.();
          }
        } else if (currentIdx === -1 || currentIdx === focusables.length - 1) {
          if (typeof ev.preventDefault === 'function') ev.preventDefault();
          focusables[0]?.focus?.();
        }
      }
    };

    const handleInputKeyDown = (ev: KeyboardEvent) => {
      const key = ev.key || '';
      if (key === 'Escape') {
        if (typeof ev.preventDefault === 'function') ev.preventDefault();
        if (typeof ev.stopPropagation === 'function') ev.stopPropagation();
        this.search.closeSearch();
      } else if (key === 'ArrowDown' && results.length > 0) {
        if (typeof ev.preventDefault === 'function') ev.preventDefault();
        const nextIdx = (safeIdx + 1) % results.length;
        this.search.activeIdx.value = nextIdx;
        this.scrollResultIntoView(results[nextIdx]);
      } else if (key === 'ArrowUp' && results.length > 0) {
        if (typeof ev.preventDefault === 'function') ev.preventDefault();
        const nextIdx = (safeIdx - 1 + results.length) % results.length;
        this.search.activeIdx.value = nextIdx;
        this.scrollResultIntoView(results[nextIdx]);
      } else if (key === 'Enter' && safeIdx >= 0 && results[safeIdx]) {
        if (typeof ev.preventDefault === 'function') ev.preventDefault();
        if (typeof ev.stopPropagation === 'function') ev.stopPropagation();
        this.selectEntry(results[safeIdx]);
      }
    };

    return (
      <div
        class="nw-search-backdrop"
        role="presentation"
        onClick={(ev: MouseEvent) => {
          if (ev.target === ev.currentTarget) this.search.closeSearch();
        }}
      >
        <div
          ref={this.modalRef}
          class="nw-search-modal"
          role="dialog"
          aria-modal="true"
          aria-label={t('SITE.SEARCH_TITLE')}
          onKeyDown={handleModalKeyDown}
        >
          <div class="nw-search-input-row">
            <NcIcon name="search" size="18px" status="primary" />
            <input
              ref={this.inputRef}
              type="search"
              role="combobox"
              aria-expanded="true"
              aria-autocomplete="list"
              class="nw-search-input"
              value={queryStr}
              placeholder={t('SITE.SEARCH_PLACEHOLDER')}
              aria-label={t('SITE.SEARCH_TITLE')}
              aria-controls="nw-search-results"
              aria-activedescendant={safeIdx >= 0 && results[safeIdx] ? `nw-sr-${results[safeIdx].id}` : undefined}
              onInput={(ev: Event) => {
                const target = ev.target as { value?: string } | null;
                this.search.query.value = target?.value ?? '';
                this.search.activeIdx.value = 0;
              }}
              onKeyDown={handleInputKeyDown}
            />
            <button
              type="button"
              class="nw-search-esc"
              onClick={() => this.search.closeSearch()}
              aria-label={t('SITE.SEARCH_HINT_CLOSE')}
            >
              ESC
            </button>
          </div>

          <div id="nw-search-results" class="nw-search-results" role="listbox" aria-label={t('SITE.SEARCH_TITLE')}>
            {results.length === 0 ? (
              <div class="nw-search-empty">{t('SITE.SEARCH_EMPTY')}</div>
            ) : (
              results.map((item, idx) => {
                const isActive = idx === safeIdx;
                return (
                  <button
                    key={item.id}
                    id={`nw-sr-${item.id}`}
                    type="button"
                    role="option"
                    aria-selected={isActive ? 'true' : 'false'}
                    class={isActive ? 'nw-search-item nw-search-item--active' : 'nw-search-item'}
                    onMouseEnter={() => {
                      this.search.activeIdx.value = idx;
                    }}
                    onClick={() => this.selectEntry(item)}
                  >
                    <span class="nw-search-item-icon">
                      <NcIcon name={item.icon} size="16px" status={isActive ? 'primary' : 'secondary'} />
                    </span>
                    <span class="nw-search-item-body">
                      <span class="nw-search-item-title">{highlightMatch(item.title, queryStr)}</span>
                      <span class="nw-search-item-sub">{item.subtitle}</span>
                    </span>
                    <span class="nw-search-item-meta">
                      <NcBadge
                        size="sm"
                        variant={item.badge === 'New' ? 'filled' : 'outline'}
                        status={item.badge === 'New' ? 'success' : item.group === 'Components' ? 'primary' : 'default'}
                      >
                        {item.badge || item.group}
                      </NcBadge>
                    </span>
                  </button>
                );
              })
            )}
          </div>

          <div class="nw-search-footer">
            <span class="nw-search-hint">
              <kbd class="nw-kbd">↑</kbd>
              <kbd class="nw-kbd">↓</kbd>
              <span>{t('SITE.SEARCH_HINT_NAV')}</span>
            </span>
            <span class="nw-search-hint">
              <kbd class="nw-kbd">↵</kbd>
              <span>{t('SITE.SEARCH_HINT_OPEN')}</span>
            </span>
            <span class="nw-search-hint">
              <kbd class="nw-kbd">Esc</kbd>
              <span>{t('SITE.SEARCH_HINT_CLOSE')}</span>
            </span>
          </div>
        </div>
      </div>
    );
  }
}
