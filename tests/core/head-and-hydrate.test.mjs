import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  h,
  signal,
  createApp,
  createHead,
  setHead,
  HEAD_TOKEN,
  serializeJsonLd,
  hydrate,
  HydrationMismatchError,
  onMount,
  getSsrState,
} from '../../packages/core/index.js';
import { createRouter, RouterView } from '../../packages/router/index.js';
import { withMockDOM } from '../ui/_mock-dom.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '../..');

describe('@nulweld/web — createHead(), SEO Head Manager, Auto-Hydrate & renderDocument()', () => {
  it('renders escaped SSR <title>, meta, canonical, OG, Twitter, JSON-LD, and htmlAttrs while rejecting unsafe URLs', () => {
    const head = createHead({
      siteName: 'Nulweld',
      siteUrl: 'https://nulweld.dev',
      titleTemplate: '%s · Nulweld',
      htmlAttrs: { lang: 'en', class: 'nc-theme-dark' },
      og: { image: '/og-image.png', type: 'website' },
    });

    head.setRoute({
      title: 'Getting Started <script>',
      description: 'Learn "Nulweld" & zero deps',
      canonical: '/docs/getting-started',
      link: [
        { rel: 'icon', href: 'javascript:alert(1)' },
        { rel: 'manifest', href: '/manifest.webmanifest' },
      ],
      jsonLd: {
        '@context': 'https://schema.org',
        '@type': 'TechArticle',
        headline: 'Breakout </script><script>alert(1)</script>',
      },
    });

    const rendered = head.renderToString();
    assert.ok(rendered.includes('<title>Getting Started &lt;script&gt; · Nulweld</title>'));
    assert.ok(rendered.includes('name="description" content="Learn &quot;Nulweld&quot; &amp; zero deps"'));
    assert.ok(rendered.includes('rel="canonical" href="https://nulweld.dev/docs/getting-started"'));
    assert.ok(rendered.includes('property="og:image" content="https://nulweld.dev/og-image.png"'));
    assert.ok(rendered.includes('name="twitter:card" content="summary_large_image"'));
    assert.ok(rendered.includes('rel="manifest" href="/manifest.webmanifest"'));
    assert.equal(rendered.includes('javascript:alert'), false, 'Unsafe javascript: link href must be rejected');
    assert.equal(rendered.includes('</script><script>'), false, 'JSON-LD must escape </script> breakout');
    assert.ok(rendered.includes('\\u003c/script\\u003e'));
    assert.deepEqual(head.getHtmlAttrs(), { lang: 'en', class: 'nc-theme-dark' });
    assert.equal(serializeJsonLd({ a: '</script>' }), '{"a":"\\u003c/script\\u003e"}');
  });

  it('integrates with @nulweld/router lazy routes, route.head, prefetch(), and app.renderDocument()', async () => {
    let loadCalls = 0;
    const LazyGuide = () => h('article', null, 'Lazy Guide Content');

    const head = createHead({
      siteUrl: 'https://nulweld.dev',
      titleTemplate: '%s | Nulweld',
      htmlAttrs: { lang: 'en' },
    });

    const router = createRouter({
      mode: 'memory',
      initialPath: '/guide/ssr',
      fallback: () => h('div', null, 'Not Found'),
      fallbackHead: { title: '404 Not Found', robots: 'noindex' },
      routes: [
        {
          path: '/',
          component: () => h('main', null, 'Home'),
          head: { title: 'Home', rawTitle: true },
        },
        {
          path: '/guide/:slug',
          load: async () => {
            loadCalls++;
            return { default: LazyGuide };
          },
          head: (route) => ({
            title: `Guide ${route.params.slug}`,
            canonical: `/guide/${route.params.slug}`,
          }),
        },
      ],
    });

    const app = createApp(() => h(RouterView));
    app.use(head).use(router);

    const doc = await app.renderDocument({ ssrState: { ok: true } });
    assert.equal(doc.status, 200);
    assert.ok(doc.html.includes('Lazy Guide Content'));
    assert.ok(doc.head.includes('<title>Guide ssr | Nulweld</title>'));
    assert.ok(doc.head.includes('href="https://nulweld.dev/guide/ssr"'));
    assert.deepEqual(doc.state, { ok: true });
    assert.equal(loadCalls, 1);

    // Prefetch on already-loaded route does not double-load
    await router.prefetch('/guide/ssr');
    assert.equal(loadCalls, 1);

    // Navigating to unknown route updates head to 404 fallbackHead
    await router.push('/missing-page');
    const doc404 = await app.renderDocument();
    assert.equal(doc404.status, 404);
    assert.ok(doc404.head.includes('<title>404 Not Found | Nulweld</title>'));
    assert.ok(doc404.head.includes('name="robots" content="noindex"'));
  });

  it('syncs browser document.head reactively and supports mount({ hydrate: "auto" }) with clean mismatch recovery', async () => {
    await withMockDOM(async ({ document }) => {
      const container = document.createElement('div');
      document.body.appendChild(container);

      // 1. Clean SSR -> auto-hydrate match
      const Page = () => {
        setHead({ title: 'Dynamic Title', description: 'Dynamic Desc' });
        return h('section', { class: 'box' }, h('h1', null, 'Hello SSR'));
      };
      const head = createHead({ htmlAttrs: { lang: 'de' } });
      const app1 = createApp(Page).use(head);
      const ssrHtml = app1.renderToString();
      assert.ok(ssrHtml.includes('Hello SSR'));

      // Populate matching DOM node manually and auto-hydrate
      const sec = document.createElement('section');
      sec.setAttribute('class', 'box');
      const h1 = document.createElement('h1');
      h1.textContent = 'Hello SSR';
      sec.appendChild(h1);
      container.appendChild(sec);

      const app2 = createApp(Page).use(createHead({ htmlAttrs: { lang: 'de' } }));
      app2.mount(container, { hydrate: 'auto' });
      assert.equal(container.firstChild, sec, 'hydrate: "auto" should reuse matching SSR DOM node');
      assert.equal(document.title, 'Dynamic Title');
      assert.equal(document.documentElement.getAttribute('lang'), 'de');
      app2.unmount();

      // 2. Deliberate mismatch recovers cleanly instead of throwing
      container.textContent = '';
      const wrong = document.createElement('p');
      wrong.textContent = 'Stale mismatch';
      container.appendChild(wrong);

      const app3 = createApp(Page).use(createHead());
      app3.mount(container, { hydrate: 'auto' });
      assert.notEqual(container.firstChild, wrong, 'Mismatched SSR DOM node must be replaced');
      assert.ok(container.textContent.includes('Hello SSR'));
      assert.equal(container.textContent.includes('Stale mismatch'), false);
      assert.ok(app3.inject(HEAD_TOKEN));
      app3.unmount();

      // 3. Empty container mounts cleanly via render() under hydrate: 'auto'
      container.textContent = '';
      const app4 = createApp(Page).use(createHead());
      app4.mount(container, { hydrate: 'auto' });
      assert.ok(container.textContent.includes('Hello SSR'));
      app4.unmount();
    });
  });

  it('C-1: publishes head.js in packages/core/package.json files and exports', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'packages/core/package.json'), 'utf8'));
    assert.ok(Array.isArray(pkg.files) && pkg.files.includes('head.js'), 'files must include head.js');
    assert.equal(pkg.exports['./head.js'], './head.js', 'exports must expose ./head.js');
  });

  it('H-1: sanitizes htmlAttrs (blocks on*, style, prototype keys), normalizes case, and protects theme classes', async () => {
    const hostileAttrs = Object.assign(Object.create(null), {
      lang: 'en',
      LANG: 'fr',
      CLASS: 'clobber-theme',
      onmouseover: 'alert(1)',
      ONLOAD: 'alert(1)',
      style: 'display:none',
      STYLE: 'color:red',
      constructor: 'bad',
      prototype: 'bad',
      ['__proto__']: 'bad',
      'Data-Mode': 'docs',
    });

    const head = createHead({ htmlAttrs: hostileAttrs });
    const resolved = head.getHtmlAttrs();

    assert.deepEqual(resolved, {
      lang: 'fr',
      class: 'clobber-theme',
      'data-mode': 'docs',
    });
    assert.equal(Object.hasOwn(resolved, 'onmouseover'), false);
    assert.equal(Object.hasOwn(resolved, 'onload'), false);
    assert.equal(Object.hasOwn(resolved, 'style'), false);
    assert.equal(Object.hasOwn(resolved, 'constructor'), false);
    assert.equal(Object.hasOwn(resolved, 'prototype'), false);
    assert.equal(Object.hasOwn(resolved, '__proto__'), false);

    await withMockDOM(async ({ document }) => {
      document.documentElement.setAttribute('class', 'nc-theme-dark');
      head.applyToDocument(document);
      assert.equal(document.documentElement.getAttribute('class'), 'nc-theme-dark', 'CLASS must not clobber theme classes');
      assert.equal(document.documentElement.getAttribute('lang'), 'fr');
      assert.equal(document.documentElement.getAttribute('data-mode'), 'docs');
      assert.equal(document.documentElement.getAttribute('onmouseover'), null);
      assert.equal(document.documentElement.getAttribute('style'), null);
    });
  });

  it('H-2: prevents TOCTOU double-coercion, rejects unsafe URLs/schemes/svg+xml/httpEquiv/URL meta, and avoids twitter:card fallback on rejected og:image', async () => {
    let linkToStringCalls = 0;
    const toctouHref = {
      toString() {
        linkToStringCalls++;
        return linkToStringCalls === 1 ? 'https://nulweld.dev/safe.css' : 'javascript:alert(1)';
      },
    };

    let ogToStringCalls = 0;
    const toctouOgTitle = {
      toString() {
        ogToStringCalls++;
        return ogToStringCalls === 1 ? 'Safe OG Title' : 'Mutated Title';
      },
    };

    let twToStringCalls = 0;
    const toctouTwTitle = {
      toString() {
        twToStringCalls++;
        return twToStringCalls === 1 ? 'Safe TW Title' : 'Mutated TW Title';
      },
    };

    const head = createHead({
      siteUrl: 'https://nulweld.dev',
      canonical: 'javascript:void(0)',
      og: {
        title: /** @type {any} */ (toctouOgTitle),
        url: '//evil.example/phish',
        image: 'data:image/svg+xml;base64,PHN2ZyBvbmxvYWQ9YWxlcnQoMSk+PC9zdmc+',
      },
      twitter: {
        title: /** @type {any} */ (toctouTwTitle),
        image: 'ftp://evil.example/img.png',
      },
      meta: [
        { httpEquiv: 'Refresh', content: '0;url=https://evil.example' },
        { httpEquiv: 'set-cookie', content: 'sid=evil' },
        { property: 'og:url', content: 'javascript:alert(1)' },
        { property: 'og:image', content: 'data:image/png;text/html,<script>alert(1)</script>' },
        { property: 'og:image:secure_url', content: '/\\evil.example/x.png' },
        { property: 'og:video', content: '\x7fjavascript:alert(1)' },
        { name: 'twitter:image', content: '//evil.example/x.png' },
        { name: 'twitter:player', content: 'vbscript:msgbox(1)' },
        { name: 'author', content: 'Nulweld' },
      ],
      link: [
        { rel: 'stylesheet', href: /** @type {any} */ (toctouHref) },
        { rel: 'icon', href: 'data:image/svg+xml;base64,PHN2Zz4=' },
        { rel: 'icon', href: 'data:image/png;text/html,<script>' },
        { rel: 'icon', href: '\x7fjavascript:alert(1)' },
        { rel: 'preload', href: '//evil.example/a.js', as: 'script' },
        { rel: 'preload', href: '/\\evil.example/b.js', as: 'script' },
        { rel: 'preload', href: '\\evil.example/c.js', as: 'script' },
        { rel: 'icon', href: 'data:image/x-icon;base64,AAABAAE=' },
      ],
    });

    const ssr = head.renderToString();
    assert.equal(linkToStringCalls, 1, 'link.href must be coerced once (no TOCTOU)');
    assert.equal(ogToStringCalls, 1, 'og values must be coerced once');
    assert.equal(twToStringCalls, 1, 'twitter values must be coerced once');

    assert.ok(ssr.includes('href="https://nulweld.dev/safe.css"'));
    assert.ok(ssr.includes('href="data:image/x-icon;base64,AAABAAE="'));
    assert.ok(ssr.includes('content="Safe OG Title"'));
    assert.ok(ssr.includes('content="Safe TW Title"'));
    assert.ok(ssr.includes('name="author" content="Nulweld"'));

    // Blocked payloads
    assert.equal(ssr.includes('javascript:'), false);
    assert.equal(ssr.includes('vbscript:'), false);
    assert.equal(ssr.includes('svg+xml'), false);
    assert.equal(ssr.includes('text/html'), false);
    assert.equal(ssr.includes('evil.example'), false);
    assert.equal(ssr.includes('http-equiv'), false, 'refresh and set-cookie httpEquiv must be blocked');
    assert.equal(ssr.includes('rel="canonical"'), false, 'javascript: canonical must not prepend siteUrl');
    assert.equal(ssr.includes('property="og:image"'), false);
    assert.equal(ssr.includes('name="twitter:image"'), false);
    assert.equal(ssr.includes('name="twitter:card"'), false, 'twitter:card fallback must not emit when og:image was rejected');

    // DOM apply also does not re-coerce stored primitives
    await withMockDOM(async ({ document }) => {
      head.applyToDocument(document);
      assert.equal(linkToStringCalls, 1, 'applyToDocument must not re-coerce link.href');
      const links = document.head.querySelectorAll('link');
      assert.equal(links.some((el) => el.getAttribute('href') === 'https://nulweld.dev/safe.css'), true);
      assert.equal(links.some((el) => String(el.getAttribute('href') || '').includes('javascript:')), false);
    });
  });

  it('H-3: supports strict hydrate(), throws on hydrate: true mismatch, and never wipes live DOM on post-commit errors under hydrate: "auto"', async () => {
    await withMockDOM(async ({ document }) => {
      const container = document.createElement('div');
      document.body.appendChild(container);

      const Simple = () => h('section', null, h('h1', null, 'Expected'));

      // 1. Direct hydrate(..., { strict: true }) throws HydrationMismatchError
      const bad = document.createElement('p');
      bad.textContent = 'Wrong';
      container.appendChild(bad);
      assert.throws(
        () => hydrate(h(Simple), container, { strict: true }),
        (err) => err instanceof HydrationMismatchError,
      );

      // 2. app.mount(container, { hydrate: true }) throws HydrationMismatchError on mismatch
      const strictApp = createApp(Simple);
      assert.throws(
        () => strictApp.mount(container, { hydrate: true }),
        (err) => err instanceof HydrationMismatchError,
      );

      // 3. app.mount(container, { hydrate: 'auto' }) invokes onMismatch warn and recovers on real mismatch
      const warnings = [];
      const origWarn = console.warn;
      console.warn = (...args) => warnings.push(args.join(' '));
      try {
        const autoApp = createApp(Simple);
        autoApp.mount(container, { hydrate: 'auto' });
        assert.equal(warnings.length, 1);
        assert.ok(warnings[0].includes('Hydration mismatch'));
        assert.equal(container.textContent, 'Expected');
        autoApp.unmount();

        // 4. Post-commit error in onMount() under hydrate: 'auto' MUST rethrow without mismatch warn or blanking DOM
        warnings.length = 0;
        container.textContent = '';
        const ssrSection = document.createElement('section');
        const ssrH1 = document.createElement('h1');
        ssrH1.textContent = 'Live SSR Content';
        ssrSection.appendChild(ssrH1);
        container.appendChild(ssrSection);

        let renderCalls = 0;
        const CrashingOnMount = () => {
          renderCalls++;
          onMount(() => {
            throw new Error('post-commit-mount-boom');
          });
          return h('section', null, h('h1', null, 'Live SSR Content'));
        };

        const crashApp = createApp(CrashingOnMount);
        assert.throws(
          () => crashApp.mount(container, { hydrate: 'auto' }),
          /post-commit-mount-boom/,
        );
        assert.equal(warnings.length, 0, 'post-commit error must NOT log a bogus hydration mismatch warning');
        assert.equal(renderCalls, 1, 'post-commit error must NOT retry with a fallback render()');
        assert.equal(container.firstChild, ssrSection, 'live hydrated DOM must NOT be wiped to a blank screen');
        assert.equal(container.textContent, 'Live SSR Content');
      } finally {
        console.warn = origWarn;
      }
    });
  });

  it('H-4: skips syncRouteHead while loading === true and handles throwing route.head on loader errors safely', async () => {
    let headCalls = 0;
    let resolveInitial;
    let resolveNext;

    const head = createHead({ titleTemplate: '%s · App' });
    const router = createRouter({
      mode: 'memory',
      initialPath: '/item/1',
      routes: [
        {
          path: '/item/:id',
          component: ({ data }) => h('div', null, data?.title ?? ''),
          loader: ({ params }) => {
            if (params.id === 'fail') {
              return Promise.reject(new Error('load failed'));
            }
            if (params.id === '1') {
              return new Promise((r) => { resolveInitial = r; });
            }
            return new Promise((r) => { resolveNext = r; });
          },
          head: (route) => {
            headCalls++;
            // Reads route.data.title directly — would crash if called while loading === true!
            return { title: route.data.title };
          },
        },
      ],
    });

    const app = createApp(() => h(RouterView));
    // Must NOT throw synchronously on initial async route
    app.use(head).use(router);
    assert.equal(router.current.value.loading, true);
    assert.equal(headCalls, 0, 'route.head must not run while initial route is loading');

    await withMockDOM(async ({ document }) => {
      const container = document.createElement('div');
      document.body.appendChild(container);
      app.mount(container);
      assert.equal(headCalls, 0, 'route.head must still wait while loading === true');

      resolveInitial({ title: 'First Item' });
      await router.isReady();
      assert.equal(headCalls, 1);
      assert.equal(document.title, 'First Item · App');

      // Navigate to another async route — must not crash or wedge loading: true
      const nav2 = router.push('/item/2');
      await Promise.resolve();
      assert.equal(router.current.value.loading, true);
      assert.equal(headCalls, 1, 'route.head must not run during intermediate loading state');

      resolveNext({ title: 'Second Item' });
      const settled2 = await nav2;
      assert.equal(settled2.loading, false);
      assert.equal(headCalls, 2);
      assert.equal(document.title, 'Second Item · App');

      // Navigate to failing loader where route.head reads undefined route.data.title -> settles cleanly
      const errState = await router.push('/item/fail');
      assert.equal(errState.loading, false);
      assert.ok(errState.error instanceof Error);

      app.unmount();
    });
  });

  it('H-5: guards View Transitions against stale navId races, awaits updateCallbackDone, and handles aborted transitions', async () => {
    const prevWindow = globalThis.window;
    const prevDocument = globalThis.document;

    /** @type {Array<{ cb: () => void, resolveDone: () => void, rejectDone: (e: any) => void, rejectReady: (e: any) => void, rejectFinished: (e: any) => void }>} */
    const transitions = [];

    const fakeWindow = {
      location: { pathname: '/', search: '', hash: '' },
      history: {
        pushState(_s, _t, url) { fakeWindow.location.pathname = String(url); },
        replaceState(_s, _t, url) { fakeWindow.location.pathname = String(url); },
        back() {},
      },
      matchMedia: () => ({ matches: false }),
      addEventListener() {},
      removeEventListener() {},
    };
    const fakeDocument = {
      startViewTransition(cb) {
        let resolveDone, rejectDone, rejectReady, rejectFinished;
        const updateCallbackDone = new Promise((res, rej) => { resolveDone = res; rejectDone = rej; });
        const ready = new Promise((_res, rej) => { rejectReady = rej; });
        const finished = new Promise((_res, rej) => { rejectFinished = rej; });
        transitions.push({ cb, resolveDone, rejectDone, rejectReady, rejectFinished });
        return { updateCallbackDone, ready, finished };
      },
    };

    globalThis.window = /** @type {any} */ (fakeWindow);
    globalThis.document = /** @type {any} */ (fakeDocument);
    try {
      const router = createRouter({
        mode: 'history',
        viewTransitions: true,
        routes: [
          { path: '/', component: () => h('div', null, 'Home') },
          { path: '/slow', component: () => h('div', null, 'Slow') },
          { path: '/fast', component: () => h('div', null, 'Fast') },
          { path: '/aborted', component: () => h('div', null, 'Aborted') },
        ],
      });

      // 1. push() waits for updateCallbackDone before resolving
      let slowResolved = false;
      const pSlow = router.push('/slow').then((st) => {
        slowResolved = true;
        return st;
      });
      await Promise.resolve();
      assert.equal(transitions.length, 1);
      assert.equal(slowResolved, false, 'push() must wait for transition.updateCallbackDone');
      assert.equal(router.current.value.path, '/');

      // 2. Concurrent push('/fast') supersedes '/slow' before VT #1 callback fires
      const pFast = router.push('/fast');
      assert.equal(transitions.length, 2);

      // Complete VT #2 first
      transitions[1].cb();
      transitions[1].resolveDone();
      const fastState = await pFast;
      assert.equal(fastState.path, '/fast');
      assert.equal(router.current.value.path, '/fast');

      // Now stale VT #1 callback fires late — MUST NOT overwrite '/fast' with '/slow'!
      transitions[0].cb();
      transitions[0].resolveDone();
      await pSlow;
      assert.equal(router.current.value.path, '/fast', 'stale View Transition callback must not overwrite newer route');

      // 3. Aborted transition rejects ready/finished/updateCallbackDone -> no unhandled rejection and state still commits
      const pAbort = router.push('/aborted');
      assert.equal(transitions.length, 3);
      transitions[2].rejectReady(new Error('AbortError: ready'));
      transitions[2].rejectFinished(new Error('AbortError: finished'));
      transitions[2].rejectDone(new Error('AbortError: updateCallbackDone'));
      const abortState = await pAbort;
      assert.equal(abortState.path, '/aborted');
      assert.equal(router.current.value.path, '/aborted');
    } finally {
      if (prevWindow === undefined) delete globalThis.window;
      else globalThis.window = prevWindow;
      if (prevDocument === undefined) delete globalThis.document;
      else globalThis.document = prevDocument;
    }
  });

  it('M-1, M-2, L-1: deep-merges setDefaults(og/twitter), preserves $-patterns in titleTemplate, keeps crossorigin="", and deduplicates case-insensitively', async () => {
    const head = createHead({
      siteUrl: 'https://nulweld.dev',
      titleTemplate: '%s · Nulweld',
      htmlAttrs: { lang: 'en', dir: 'ltr' },
      og: { image: '/banner.png', imageAlt: 'Banner', type: 'website' },
      twitter: { card: 'summary_large_image', site: '@nulweld' },
    });

    // M-1: setDefaults deep-merges og & twitter without wiping existing keys
    head.setDefaults({
      htmlAttrs: { lang: 'de' },
      og: { locale: 'de_DE' },
      twitter: { creator: '@team' },
    });

    head.setRoute({
      // M-2: $&, $', $`, $$, $1 must not be expanded by String.prototype.replace
      title: "Sale $& $' $` $$ $1",
      description: 'Shorthand desc',
      canonical: '/shorthand',
      meta: [
        { name: 'Description', content: 'Explicit Description Wins' },
        { httpEquiv: 'Content-Language', content: 'en' },
        { httpEquiv: 'content-language', content: 'de' },
      ],
      link: [
        { rel: 'CANONICAL', href: 'https://nulweld.dev/explicit' },
        { rel: 'preconnect', href: 'https://cdn.nulweld.dev', crossorigin: '' },
      ],
    });

    const desc = head.resolve();
    assert.equal(desc.title, "Sale $& $' $` $$ $1 · Nulweld");
    assert.deepEqual(desc.htmlAttrs, { lang: 'de', dir: 'ltr' });

    const ssr = head.renderToString();
    assert.ok(ssr.includes('property="og:image" content="https://nulweld.dev/banner.png"'), 'og.image must be preserved');
    assert.ok(ssr.includes('property="og:image:alt" content="Banner"'), 'og.imageAlt must be preserved');
    assert.ok(ssr.includes('property="og:type" content="website"'), 'og.type must be preserved');
    assert.ok(ssr.includes('property="og:locale" content="de_DE"'));
    assert.ok(ssr.includes('name="twitter:site" content="@nulweld"'), 'twitter.site must be preserved');
    assert.ok(ssr.includes('name="twitter:creator" content="@team"'));
    assert.ok(ssr.includes('crossorigin=""'), 'empty crossorigin="" must be preserved in SSR');

    // Case-insensitive dedup
    const descMetas = desc.meta.filter((m) => m.name?.toLowerCase() === 'description');
    assert.equal(descMetas.length, 1);
    assert.equal(descMetas[0].content, 'Explicit Description Wins');

    const httpLangMetas = desc.meta.filter((m) => m.httpEquiv?.toLowerCase() === 'content-language');
    assert.equal(httpLangMetas.length, 1);
    assert.equal(httpLangMetas[0].content, 'de');

    const canonicalLinks = desc.link.filter((l) => l.rel.toLowerCase() === 'canonical');
    assert.equal(canonicalLinks.length, 1);
    assert.equal(canonicalLinks[0].href, 'https://nulweld.dev/explicit');

    await withMockDOM(async ({ document }) => {
      head.applyToDocument(document);
      const preconnect = document.head.querySelectorAll('link').find((el) => el.getAttribute('rel') === 'preconnect');
      assert.ok(preconnect);
      assert.equal(preconnect.getAttribute('crossorigin'), '');
    });
  });

  it('M-3: avoids SSR effect leaks & redundant syncRouteHead calls, supports reverse use(router).use(head), and defers DOM head writes until mount()', async () => {
    // 1. SSR app.use(head).use(router) -> 0 leaked router.current subs, dynamic route.head runs once on install + once in SSR renderToString (no redundant onInit call)
    let headCalls1 = 0;
    const head1 = createHead({ siteUrl: 'https://nulweld.dev' });
    const router1 = createRouter({
      mode: 'memory',
      initialPath: '/',
      routes: [
        {
          path: '/',
          component: () => h('div', null, 'Home'),
          head: () => {
            headCalls1++;
            return { title: 'Home SSR' };
          },
        },
      ],
    });
    const app1 = createApp(() => h(RouterView)).use(head1).use(router1);
    const doc1 = await app1.renderDocument();
    assert.equal(doc1.head.includes('<title>Home SSR</title>'), true);
    assert.equal(headCalls1, 2, 'dynamic route.head should run once on install and once inside SSR renderToString (no redundant onInit call)');
    assert.equal(router1.current._subs.size, 0, 'SSR app must not leak effect subscriptions on router.current');

    // Static route.head object syncs setRoute only once across install + renderDocument
    const staticHead = createHead({ siteUrl: 'https://nulweld.dev' });
    let setRouteCalls = 0;
    const origSetRoute = staticHead.setRoute;
    staticHead.setRoute = (...args) => {
      setRouteCalls++;
      return origSetRoute(...args);
    };
    const staticRouter = createRouter({
      mode: 'memory',
      initialPath: '/',
      routes: [{ path: '/', component: () => h('div', null, 'Static'), head: { title: 'Static SSR' } }],
    });
    const staticApp = createApp(() => h(RouterView)).use(staticHead).use(staticRouter);
    const staticDoc = await staticApp.renderDocument();
    assert.equal(staticDoc.head.includes('<title>Static SSR</title>'), true);
    assert.equal(setRouteCalls, 1, 'static route.head should sync setRoute exactly once across install + renderDocument');

    // 2. Reverse order app.use(router).use(head) syncs initial route head immediately and re-evaluates dynamic head once in renderDocument
    let headCalls2 = 0;
    const head2 = createHead({ siteUrl: 'https://nulweld.dev' });
    const router2 = createRouter({
      mode: 'memory',
      initialPath: '/about',
      routes: [
        {
          path: '/about',
          component: () => h('div', null, 'About'),
          head: () => {
            headCalls2++;
            return { title: 'About Reverse' };
          },
        },
      ],
    });
    const app2 = createApp(() => h(RouterView)).use(router2).use(head2);
    assert.equal(head2.resolve().title, 'About Reverse', 'reverse use(router).use(head) must sync initial route head');
    const doc2 = await app2.renderDocument();
    assert.equal(doc2.head.includes('<title>About Reverse</title>'), true);
    assert.equal(headCalls2, 2);
    assert.equal(router2.current._subs.size, 0);

    // 3. In MockDOM (where global document exists), app.use(head) + renderToString() must NOT touch document.head until mount()
    await withMockDOM(async ({ document }) => {
      document.title = 'Static SSR Title';
      const ssrMeta = document.createElement('meta');
      ssrMeta.setAttribute('name', 'description');
      ssrMeta.setAttribute('content', 'Pre-rendered SSR');
      ssrMeta.setAttribute('data-nw-head', '1');
      document.head.appendChild(ssrMeta);

      const head3 = createHead({ title: 'Defaults Only', description: 'Default Desc' });
      const app3 = createApp(() => h('div', null, 'Hello')).use(head3);
      assert.equal(document.title, 'Static SSR Title', 'use(head) must not clobber SSR title before mount()');
      assert.equal(document.head.childNodes.includes(ssrMeta), true, 'use(head) must not wipe SSR head before mount()');

      app3.renderToString();
      assert.equal(document.title, 'Static SSR Title', 'renderToString() must not mutate document.head');
      assert.equal(document.head.childNodes.includes(ssrMeta), true);

      // Once mounted, head syncs immediately and cleans up on unmount
      const root = document.createElement('div');
      document.body.appendChild(root);
      app3.mount(root);
      assert.equal(document.title, 'Defaults Only');
      app3.unmount();
    });
  });

  it('M-4: batches setRoute(), removes stale htmlAttrs, deduplicates static OG/Twitter/robots/description/canonical safely, and cleans up on unmount()', async () => {
    await withMockDOM(async ({ document }) => {
      document.documentElement.setAttribute('class', 'nc-theme-dark');

      // Seed static fallback tags in <head> (including ones that must be deduped and ones that must stay)
      const addStatic = (tag, attrs) => {
        const el = document.createElement(tag);
        for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
        document.head.appendChild(el);
        return el;
      };
      const keepCharset = addStatic('meta', { charset: 'utf-8' });
      addStatic('meta', { name: 'description', content: 'Static desc' });
      addStatic('meta', { name: 'robots', content: 'index,follow' });
      addStatic('meta', { property: 'og:title', content: 'Static OG' });
      addStatic('meta', { name: 'twitter:card', content: 'summary' });
      addStatic('link', { rel: 'canonical', href: 'https://nulweld.dev/static' });

      const head = createHead({
        siteUrl: 'https://nulweld.dev',
        htmlAttrs: { lang: 'en' },
      });

      // Track document.title writes to verify setRoute() batches atomically without flashing stale pagePatch
      /** @type {string[]} */
      const titleWrites = [];
      let docTitle = '';
      Object.defineProperty(document, 'title', {
        get() { return docTitle; },
        set(val) {
          docTitle = val;
          titleWrites.push(val);
        },
        configurable: true,
      });

      const app = createApp(() => h('div', null, 'App')).use(head);
      const root = document.createElement('div');
      document.body.appendChild(root);

      head.setRoute({
        title: 'Route One',
        description: 'Managed desc',
        robots: 'noindex',
        canonical: '/one',
        og: { title: 'Managed OG', image: '/one.png' },
        meta: [{ name: 'weird"attr]name', content: 'safe' }],
        htmlAttrs: { dir: 'rtl', 'data-route': 'one' },
      });
      head.set({ title: 'Page Override' });

      app.mount(root);
      assert.equal(document.title, 'Page Override');
      assert.equal(document.documentElement.getAttribute('lang'), 'en');
      assert.equal(document.documentElement.getAttribute('dir'), 'rtl');
      assert.equal(document.documentElement.getAttribute('data-route'), 'one');
      assert.equal(document.documentElement.getAttribute('class'), 'nc-theme-dark');

      // Static fallbacks were deduplicated without touching unrelated static tags
      assert.equal(document.head.childNodes.includes(keepCharset), true);
      assert.equal(
        document.head.querySelectorAll('meta').filter((el) => el.getAttribute('name') === 'description').length,
        1,
      );
      assert.equal(
        document.head.querySelectorAll('meta').filter((el) => el.getAttribute('name') === 'robots').length,
        1,
      );
      assert.equal(
        document.head.querySelectorAll('meta').filter((el) => el.getAttribute('property') === 'og:title').length,
        1,
      );
      assert.equal(
        document.head.querySelectorAll('meta').filter((el) => el.getAttribute('name') === 'twitter:card').length,
        1,
      );
      assert.equal(
        document.head.querySelectorAll('link').filter((el) => el.getAttribute('rel') === 'canonical').length,
        1,
      );

      // setRoute() must batch routePatch + pagePatch=null into a SINGLE DOM apply (never flashing Page Override)
      titleWrites.length = 0;
      head.setRoute({
        title: 'Route Two',
        htmlAttrs: { dir: null },
      });
      assert.deepEqual(titleWrites, ['Route Two'], 'setRoute() must apply once via batch() without flashing stale pagePatch');
      assert.equal(document.documentElement.getAttribute('dir'), null, 'null htmlAttr must be removed');
      assert.equal(document.documentElement.getAttribute('data-route'), null, 'omitted route htmlAttr must be removed');
      assert.equal(document.documentElement.getAttribute('lang'), 'en', 'default htmlAttr must remain');
      assert.equal(document.documentElement.getAttribute('class'), 'nc-theme-dark');

      // unmount() removes all managed [data-nw-head="1"] nodes and tracked htmlAttrs
      app.unmount();
      assert.equal(document.head.querySelectorAll('[data-nw-head="1"]').length, 0);
      assert.equal(document.head.childNodes.includes(keepCharset), true, 'static non-managed head nodes must remain');
      assert.equal(document.documentElement.getAttribute('lang'), null, 'managed htmlAttrs must be removed on unmount');
      assert.equal(document.documentElement.getAttribute('class'), 'nc-theme-dark', 'theme class must remain on unmount');
    });
  });

  it('L-2: reuses in-flight prefetchCache promise in finalizeAsync() and widens RouteHeadResolver in router index.d.ts', async () => {
    let loadCalls = 0;
    let resolveLoad;
    const LazyPage = () => h('div', null, 'Prefetched');

    const router = createRouter({
      mode: 'memory',
      routes: [
        { path: '/', component: () => h('div', null, 'Home') },
        {
          path: '/lazy',
          load: () => {
            loadCalls++;
            return new Promise((r) => { resolveLoad = r; });
          },
        },
        {
          path: '/broken',
          load: async () => {
            throw new Error('chunk-404');
          },
        },
      ],
    });

    // Hover starts prefetch(), immediate click starts push() while load() is still in flight
    const pf = router.prefetch('/lazy');
    const nav = router.push('/lazy');
    await Promise.resolve();
    assert.equal(loadCalls, 1, 'finalizeAsync() must reuse in-flight prefetchCache instead of calling load() twice');

    resolveLoad({ default: LazyPage });
    const [_, state] = await Promise.all([pf, nav]);
    assert.equal(state.component, LazyPage);
    assert.equal(loadCalls, 1);

    // Concurrent failing prefetch() + push() surfaces the error on push() without unhandled rejection on prefetch()
    let failCalls = 0;
    let rejectFail;
    const failRouter = createRouter({
      mode: 'memory',
      routes: [
        { path: '/', component: () => h('div', null, 'Home') },
        {
          path: '/fail-lazy',
          load: () => {
            failCalls++;
            return new Promise((_r, rej) => { rejectFail = rej; });
          },
        },
      ],
    });
    const pfFail = failRouter.prefetch('/fail-lazy');
    const navFail = failRouter.push('/fail-lazy');
    await Promise.resolve();
    assert.equal(failCalls, 1);
    rejectFail(new Error('network-fail'));
    await pfFail; // must resolve cleanly without throwing
    const failState = await navFail;
    assert.ok(failState.error instanceof Error);
    assert.equal(failState.error.message, 'network-fail');
    assert.equal(failCalls, 1);

    // Verify RouteHeadResolver allows returning undefined in packages/router/index.d.ts
    const routerDts = fs.readFileSync(path.join(REPO_ROOT, 'packages/router/index.d.ts'), 'utf8');
    assert.match(
      routerDts,
      /export type RouteHeadResolver = HeadInput \| \(\(route: RouteState\) => HeadInput \| null \| undefined\);/,
    );
  });

  it('M-4: reactively re-evaluates function route.head on signal changes, retains plugin onMount hooks across remounts, and isolates throwing onMount hooks', async () => {
    await withMockDOM(async ({ document }) => {
      const container = document.createElement('div');
      document.body.appendChild(container);

      const locale = signal('en');
      const head = createHead({
        titleTemplate: '%s · Nulweld',
        htmlAttrs: { 'data-app': '1' },
      });
      const router = createRouter({
        mode: 'memory',
        initialPath: '/docs',
        fallback: () => h('div', null, 'Not Found'),
        fallbackHead: () => ({
          title: locale.value === 'de' ? 'Nicht gefunden' : 'Not Found',
        }),
        routes: [
          {
            path: '/docs',
            component: () => h('main', null, 'Docs'),
            head: () => ({
              title: locale.value === 'de' ? 'Dokumentation' : 'Documentation',
              description: locale.value === 'de' ? 'Leitfaden' : 'Guides',
            }),
          },
          {
            path: '/about',
            component: () => h('main', null, 'About'),
            head: () => ({
              title: locale.value === 'de' ? 'Über uns' : 'About Us',
            }),
          },
        ],
      });

      const app = createApp(() => h(RouterView)).use(head).use(router);

      // 1. Mount & verify reactive signal updates inside route.head() on the SAME route
      app.mount(container);
      assert.equal(document.title, 'Documentation · Nulweld');
      assert.equal(
        document.head.querySelectorAll('meta').find((el) => el.getAttribute('name') === 'description')?.getAttribute('content'),
        'Guides',
      );

      locale.value = 'de';
      assert.equal(document.title, 'Dokumentation · Nulweld', 'function route.head must react to signal changes without navigating');
      assert.equal(
        document.head.querySelectorAll('meta').find((el) => el.getAttribute('name') === 'description')?.getAttribute('content'),
        'Leitfaden',
      );

      // Reactive fallbackHead() also updates on signal change
      await router.push('/does-not-exist');
      assert.equal(document.title, 'Nicht gefunden · Nulweld');
      locale.value = 'en';
      assert.equal(document.title, 'Not Found · Nulweld');

      // 2. Unmount cleans up DOM and disposes subscriptions; remount restarts BOTH head & router DOM sync effects!
      await router.push('/docs');
      assert.equal(document.title, 'Documentation · Nulweld');
      app.unmount();
      assert.equal(locale._subs.size, 0, 'unmount must dispose reactive route.head signal subscriptions');
      assert.equal(router.current._subs.size, 0, 'unmount must dispose router head sync effect');
      assert.equal(document.head.querySelectorAll('[data-nw-head="1"]').length, 0);
      assert.equal(document.documentElement.getAttribute('data-app'), null);

      document.title = 'Stale Title';
      app.mount(container);
      assert.equal(document.title, 'Documentation · Nulweld', 'createHead() DOM sync must restart after remount');
      assert.equal(document.documentElement.getAttribute('data-app'), '1');

      locale.value = 'de';
      assert.equal(document.title, 'Dokumentation · Nulweld', 'reactive route.head must work after remount');

      await router.push('/about');
      assert.equal(document.title, 'Über uns · Nulweld', 'router navigation head sync must work after remount');

      head.set({ title: 'Imperative Override' });
      assert.equal(document.title, 'Imperative Override · Nulweld');

      app.unmount();
      assert.equal(locale._subs.size, 0);
      assert.equal(router.current._subs.size, 0);

      // 3. Per-hook error isolation in app.onMount() ensures subsequent plugin hooks (createHead/createRouter) still run
      const isoContainer = document.createElement('div');
      document.body.appendChild(isoContainer);
      const isoHead = createHead({ title: 'Isolated Head' });
      let laterHookRan = false;
      const isoApp = createApp(() => h('div', null, 'iso'))
        .onMount(() => {
          throw new Error('first-onMount-boom');
        })
        .use(isoHead)
        .onMount(() => {
          laterHookRan = true;
        });

      document.title = 'Before Iso';
      assert.throws(() => isoApp.mount(isoContainer), /first-onMount-boom/);
      assert.equal(laterHookRan, true, 'subsequent app.onMount hooks must still run when an earlier hook throws');
      assert.equal(document.title, 'Isolated Head', 'createHead() onMount hook must still run despite earlier throwing hook');
      isoApp.unmount();
    });
  });

  it('M-1: evaluates dynamic route.head(r) with active ssrState and app.onInit() state in renderDocument() and renderToString()', async () => {
    // 1. Sync route reading getSsrState() AND a signal populated in app.onInit()
    const initTag = signal('before-init');
    const syncHead = createHead({ titleTemplate: '%s · App' });
    const syncRouter = createRouter({
      mode: 'memory',
      initialPath: '/docs',
      routes: [
        {
          path: '/docs',
          component: () => h('main', null, `Body:${getSsrState()?.title || 'none'}`),
          head: () => ({
            title: `${getSsrState()?.title || 'stale'} (${initTag.value})`,
          }),
        },
      ],
    });

    const syncApp = createApp(() => h(RouterView))
      .use(syncHead)
      .use(syncRouter)
      .onInit(() => {
        initTag.value = getSsrState()?.initLabel || 'init-ok';
      });

    const doc1 = await syncApp.renderDocument({ ssrState: { title: 'SSR One', initLabel: 'from-onInit' } });
    assert.ok(doc1.html.includes('Body:SSR One'));
    assert.ok(doc1.head.includes('<title>SSR One (from-onInit) · App</title>'), `Unexpected head: ${doc1.head}`);

    // Subsequent renderDocument with different ssrState must re-evaluate dynamic route.head(r)
    const doc2 = await syncApp.renderDocument({ ssrState: { title: 'SSR Two' } });
    assert.ok(doc2.head.includes('<title>SSR Two (from-onInit) · App</title>'), `Unexpected head on 2nd renderDocument: ${doc2.head}`);

    // Direct app.renderToString({ ssrState }) + head.renderToString() must also sync dynamic route.head(r)
    const html3 = syncApp.renderToString({ ssrState: { title: 'Direct Three' } });
    assert.ok(html3.includes('Body:Direct Three'));
    const head3 = syncHead.renderToString();
    assert.ok(head3.includes('<title>Direct Three (from-onInit) · App</title>'), `Unexpected head on renderToString: ${head3}`);

    // 2. Async loader route combining r.data + getSsrState() + app.onInit() state
    const asyncInit = signal('uninit');
    const asyncHead = createHead({ titleTemplate: '%s | Async' });
    const asyncRouter = createRouter({
      mode: 'memory',
      initialPath: '/order/42',
      routes: [
        {
          path: '/order/:id',
          loader: async ({ params }) => ({ orderNo: `ORD-${params.id}` }),
          component: () => h('section', null, 'OrderPage'),
          head: (r) => ({
            title: `${r.data?.orderNo || 'missing'}:${getSsrState()?.tenant || 'none'}:${asyncInit.value}`,
          }),
        },
      ],
    });

    const asyncApp = createApp(() => h(RouterView))
      .use(asyncHead)
      .use(asyncRouter)
      .onInit(() => {
        asyncInit.value = getSsrState()?.env || 'prod';
      });

    const asyncDoc = await asyncApp.renderDocument({ ssrState: { tenant: 'Acme', env: 'staging' } });
    assert.equal(asyncDoc.status, 200);
    assert.ok(asyncDoc.head.includes('<title>ORD-42:Acme:staging | Async</title>'), `Unexpected async head: ${asyncDoc.head}`);

    // Direct renderToString after async route settled also re-evaluates dynamic route.head(r)
    asyncApp.renderToString({ ssrState: { tenant: 'Beta' } });
    assert.ok(asyncHead.renderToString().includes('<title>ORD-42:Beta:staging | Async</title>'));

    // 3. Component setHead() during SSR still overrides dynamic route.head(r)
    const overrideHead = createHead({ titleTemplate: '%s · Site' });
    const overrideRouter = createRouter({
      mode: 'memory',
      initialPath: '/override',
      routes: [
        {
          path: '/override',
          component: () => {
            setHead({ title: `Page ${getSsrState()?.page || 'X'}` });
            return h('div', null, 'Override');
          },
          head: () => ({ title: `Route ${getSsrState()?.page || 'Y'}` }),
        },
      ],
    });
    const overrideApp = createApp(() => h(RouterView)).use(overrideHead).use(overrideRouter);
    const overrideDoc = await overrideApp.renderDocument({ ssrState: { page: 'Custom' } });
    assert.ok(overrideDoc.head.includes('<title>Page Custom · Site</title>'), `Component setHead must win over route.head: ${overrideDoc.head}`);
  });
});
