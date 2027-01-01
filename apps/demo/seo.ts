import type { HeadInput } from '@nulweld/web';
import type { RouteState } from '@nulweld/router';
import { DOC_ARTICLES, findDocBySlug } from './data/docs.ts';
import {
  COMPONENTS_CATALOG,
  getComponentBySlug,
} from './data/components-catalog.ts';
import { stripInlineMarkdown } from './components/search-modal.tsx';
import { GITHUB_REPO_URL, NPM_PACKAGE_URL } from './components/github-icon.tsx';
import { NULWELD_VERSION } from './version.ts';

export const DEFAULT_SITE_NAME = 'Nulweld';
export const DEFAULT_OG_IMAGE = '/og-image.png';
export const DEFAULT_OG_IMAGE_ALT =
  'Nulweld — Full-Stack Web. Zero Dependencies. Native TSX & SCSS, Signals, 38 Nc* UI Components, ORM & Node 24 SSR.';

function resolveAbs(path: string, siteUrl?: string): string {
  const cleanBase = (siteUrl || '').replace(/\/+$/, '');
  const norm = path.startsWith('/') ? path : `/${path}`;
  return cleanBase ? `${cleanBase}${norm}` : norm;
}

export function buildSiteHeadDefaults(opts: {
  siteUrl?: string;
  locale: 'en' | 'de';
  theme: 'default' | 'dark';
}): HeadInput {
  return {
    siteName: DEFAULT_SITE_NAME,
    siteUrl: opts.siteUrl || '',
    titleTemplate: '%s · Nulweld',
    htmlAttrs: {
      lang: opts.locale,
      class: opts.theme === 'dark' ? 'nc-theme-dark' : 'nc-theme-default',
    },
    og: {
      siteName: DEFAULT_SITE_NAME,
      type: 'website',
      image: DEFAULT_OG_IMAGE,
      imageAlt: DEFAULT_OG_IMAGE_ALT,
      locale: opts.locale === 'de' ? 'de_DE' : 'en_US',
    },
    twitter: {
      card: 'summary_large_image',
      image: DEFAULT_OG_IMAGE,
      imageAlt: DEFAULT_OG_IMAGE_ALT,
    },
  };
}

export function resolveHomeHead(siteUrl?: string): HeadInput {
  const description =
    'Nulweld is a 100% zero-dependency full-stack web framework on native ESM and Node 24+: native .tsx & .scss compilers, fine-grained Signals, 38 Fluent Nc* components, isomorphic DTOs, Data Mapper ORM, and built-in Runtime SSR.';
  const homeUrl = resolveAbs('/', siteUrl);
  return {
    title: 'Nulweld — Full-Stack Web. Zero Dependencies.',
    rawTitle: true,
    description,
    canonical: '/',
    og: {
      type: 'website',
      url: '/',
      title: 'Nulweld — Full-Stack Web. Zero Dependencies.',
      description,
    },
    jsonLd: [
      {
        '@context': 'https://schema.org',
        '@type': 'SoftwareApplication',
        name: 'Nulweld',
        applicationCategory: 'DeveloperApplication',
        operatingSystem: 'Cross-platform (Node.js 24+, Modern Browsers)',
        softwareVersion: NULWELD_VERSION,
        license: 'https://opensource.org/licenses/MIT',
        url: homeUrl,
        codeRepository: GITHUB_REPO_URL,
        sameAs: [GITHUB_REPO_URL, NPM_PACKAGE_URL],
        description,
        offers: {
          '@type': 'Offer',
          price: '0',
          priceCurrency: 'USD',
        },
      },
      {
        '@context': 'https://schema.org',
        '@type': 'WebSite',
        name: 'Nulweld',
        url: homeUrl,
        description,
      },
    ],
  };
}

export function resolveDocsHead(
  route: RouteState,
  siteUrl?: string,
): HeadInput {
  const slug = route.params?.slug;
  const article = slug ? findDocBySlug(slug) : DOC_ARTICLES[0];
  if (!article) {
    return resolveNotFoundHead(route);
  }
  const canonical = `/docs/${article.slug}`;
  const summary = stripInlineMarkdown(article.summary);
  const fullUrl = resolveAbs(canonical, siteUrl);
  const firstDocUrl = resolveAbs(`/docs/${DOC_ARTICLES[0].slug}`, siteUrl);
  const breadcrumbItems =
    article.slug === DOC_ARTICLES[0].slug
      ? [
          {
            '@type': 'ListItem',
            position: 1,
            name: 'Home',
            item: resolveAbs('/', siteUrl),
          },
          {
            '@type': 'ListItem',
            position: 2,
            name: article.title,
            item: fullUrl,
          },
        ]
      : [
          {
            '@type': 'ListItem',
            position: 1,
            name: 'Home',
            item: resolveAbs('/', siteUrl),
          },
          {
            '@type': 'ListItem',
            position: 2,
            name: 'Docs',
            item: firstDocUrl,
          },
          {
            '@type': 'ListItem',
            position: 3,
            name: article.title,
            item: fullUrl,
          },
        ];
  return {
    title: `${article.title} — Documentation`,
    description: summary,
    canonical,
    og: {
      type: 'article',
      url: canonical,
      title: `${article.title} · Nulweld Docs`,
      description: summary,
    },
    jsonLd: [
      {
        '@context': 'https://schema.org',
        '@type': 'TechArticle',
        headline: article.title,
        description: summary,
        url: fullUrl,
        articleSection: article.category,
        publisher: { '@type': 'Organization', name: 'Nulweld' },
      },
      {
        '@context': 'https://schema.org',
        '@type': 'BreadcrumbList',
        itemListElement: breadcrumbItems,
      },
    ],
  };
}

export function resolveComponentsHead(
  route: RouteState,
  siteUrl?: string,
): HeadInput {
  const name = route.params?.name;
  if (!name) {
    const desc =
      'Explore all 38 zero-dependency Fluent Nulweld Components (Nc*) backed by 775 Light/Dark CSS tokens, interactive live workbenches, and accessible SSR-safe markup.';
    return {
      title: '38 Fluent UI Components (Nc*)',
      description: desc,
      canonical: '/components',
      og: {
        type: 'website',
        url: '/components',
        title: '38 Fluent UI Components (Nc*) · Nulweld',
        description: desc,
      },
      jsonLd: {
        '@context': 'https://schema.org',
        '@type': 'BreadcrumbList',
        itemListElement: [
          {
            '@type': 'ListItem',
            position: 1,
            name: 'Home',
            item: resolveAbs('/', siteUrl),
          },
          {
            '@type': 'ListItem',
            position: 2,
            name: 'Components',
            item: resolveAbs('/components', siteUrl),
          },
        ],
      },
    };
  }

  const item = getComponentBySlug(name);
  if (!item) {
    return resolveNotFoundHead(route);
  }
  const canonical = `/components/${item.slug}`;
  const fullUrl = resolveAbs(canonical, siteUrl);
  const desc = `${item.symbol} (${item.title}) — ${item.summary} Interactive workbench, live TSX generator, and Props API in @nulweld/components.`;
  return {
    title: `${item.symbol} (${item.title}) — UI Component`,
    description: desc,
    canonical,
    og: {
      type: 'article',
      url: canonical,
      title: `${item.symbol} · Nulweld Components`,
      description: desc,
    },
    jsonLd: [
      {
        '@context': 'https://schema.org',
        '@type': 'TechArticle',
        headline: `${item.symbol} — ${item.title}`,
        description: desc,
        url: fullUrl,
        articleSection: item.category,
      },
      {
        '@context': 'https://schema.org',
        '@type': 'BreadcrumbList',
        itemListElement: [
          {
            '@type': 'ListItem',
            position: 1,
            name: 'Home',
            item: resolveAbs('/', siteUrl),
          },
          {
            '@type': 'ListItem',
            position: 2,
            name: 'Components',
            item: resolveAbs('/components', siteUrl),
          },
          {
            '@type': 'ListItem',
            position: 3,
            name: item.symbol,
            item: fullUrl,
          },
        ],
      },
    ],
  };
}

export function resolvePlaygroundHead(siteUrl?: string): HeadInput {
  const desc =
    'Interactive Nulweld Playground with 5 live browser labs: Signals DAG Visualizer, Schema & DTO Validator, 7-Stage Pipeline & Custom Guards Simulator, 775-Token Theme Explorer, and 12-Package Architecture Graph.';
  return {
    title: 'Interactive Playground — 5 Live Labs',
    description: desc,
    canonical: '/playground',
    og: {
      type: 'website',
      url: '/playground',
      title: 'Interactive Playground · Nulweld',
      description: desc,
    },
    jsonLd: {
      '@context': 'https://schema.org',
      '@type': 'BreadcrumbList',
      itemListElement: [
        {
          '@type': 'ListItem',
          position: 1,
          name: 'Home',
          item: resolveAbs('/', siteUrl),
        },
        {
          '@type': 'ListItem',
          position: 2,
          name: 'Playground',
          item: resolveAbs('/playground', siteUrl),
        },
      ],
    },
  };
}

export function resolveNotFoundHead(_route?: RouteState): HeadInput {
  return {
    title: '404 — Page Not Found',
    description:
      'The requested page does not exist on the Nulweld documentation portal.',
    robots: 'noindex, nofollow',
  };
}

export function getDemoSitemapRoutes() {
  return [
    { path: '/', changefreq: 'weekly', priority: 1.0 },
    ...DOC_ARTICLES.map((doc, idx) => ({
      path: `/docs/${doc.slug}`,
      changefreq: 'weekly',
      priority: idx === 0 ? 0.9 : 0.8,
    })),
    { path: '/components', changefreq: 'weekly', priority: 0.9 },
    ...COMPONENTS_CATALOG.map((comp) => ({
      path: `/components/${comp.slug}`,
      changefreq: 'monthly',
      priority: 0.7,
    })),
    { path: '/playground', changefreq: 'weekly', priority: 0.8 },
  ];
}
