import { createDemoApp } from './app.tsx';
import { getDemoSitemapRoutes } from './seo.ts';
import type { LocaleCode } from './i18n/messages.ts';

function resolveRequestTheme(ctx: { cookies?: Record<string, string> }): 'default' | 'dark' {
  const cookieVal = String(ctx?.cookies?.['nw-theme'] || '').trim().toLowerCase();
  if (cookieVal === 'default' || cookieVal === 'light') return 'default';
  if (cookieVal === 'dark') return 'dark';
  return 'dark';
}

function resolveRequestLocale(ctx: { cookies?: Record<string, string> }): LocaleCode {
  const cookieVal = String(ctx?.cookies?.['nw-locale'] || '').trim().toLowerCase();
  if (cookieVal === 'de') return 'de';
  return 'en';
}

/**
 * Framework Runtime SSR entrypoint invoked automatically by `@nulweld/server` `WebAppModule({ mode: 'ssr' })`.
 */
export async function render(
  ctx: {
    url?: URL;
    pathname?: string;
    cookies?: Record<string, string>;
    getHeader?: (name: string) => string | null;
  },
  meta?: { siteUrl?: string },
) {
  const theme = resolveRequestTheme(ctx);
  const locale = resolveRequestLocale(ctx);
  const pathname = ctx.pathname || ctx.url?.pathname || '/';
  const initialPath =
    ctx.url && ctx.url.search && !pathname.includes('?')
      ? `${pathname}${ctx.url.search}`
      : pathname;
  const siteUrl = meta?.siteUrl || '';

  const app = createDemoApp({
    mode: 'memory',
    initialPath,
    theme,
    locale,
    siteUrl,
    stylesHref: '/packages/styles/nulweld-styles.css',
  });

  const doc = await app.renderDocument({
    ssrState: { theme, locale, siteUrl },
  });

  // Ensure real HTTP 404 whenever fallback or dynamic slug NotFoundPage renders noindex
  const status = doc.status === 404 || doc.head.includes('noindex, nofollow') ? 404 : 200;

  return {
    ...doc,
    status,
  };
}

export function getSitemapRoutes() {
  return getDemoSitemapRoutes();
}
