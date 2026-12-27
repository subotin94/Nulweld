import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { compileTsx } from '../../packages/cli/tsx-compiler.mjs';
import { compileScss } from '../../packages/cli/scss-compiler.mjs';
import { plainToInstance, validate } from '../../packages/schema/index.js';
import { withMockDOM } from './_mock-dom.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '../..');
const DEMO_DIR = path.join(ROOT_DIR, 'apps', 'demo');
const TOKENS_CSS = fs.readFileSync(
  path.join(ROOT_DIR, 'packages', 'styles', 'tokens.css'),
  'utf8',
);

const IMPORT_MAP_ABS = {
  '@nulweld/web': pathToFileURL(path.join(ROOT_DIR, 'packages/core/index.js')).href,
  '@nulweld/router': pathToFileURL(path.join(ROOT_DIR, 'packages/router/index.js')).href,
  '@nulweld/i18n': pathToFileURL(path.join(ROOT_DIR, 'packages/i18n/index.js')).href,
  '@nulweld/http': pathToFileURL(path.join(ROOT_DIR, 'packages/http/index.js')).href,
  '@nulweld/schema': pathToFileURL(path.join(ROOT_DIR, 'packages/schema/index.js')).href,
  '@nulweld/ui': pathToFileURL(path.join(ROOT_DIR, 'packages/ui/index.js')).href,
};

function walkFiles(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkFiles(full, out);
    else out.push(full);
  }
  return out;
}

/**
 * Compile all demo `.ts`/`.tsx` files into a temporary ESM mirror with rewritten
 * `@nulweld/*` and relative `.ts`/`.tsx` imports so real demo modules execute in Node tests.
 */
function buildCompiledDemoMirror() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nulweld-demo-website-'));
  const files = walkFiles(DEMO_DIR).filter((f) => f.endsWith('.ts') || f.endsWith('.tsx'));

  for (const srcFile of files) {
    const rel = path.relative(DEMO_DIR, srcFile);
    const outRel = rel.replace(/\.tsx?$/, '.mjs');
    const outFile = path.join(tmpDir, outRel);
    fs.mkdirSync(path.dirname(outFile), { recursive: true });

    const source = fs.readFileSync(srcFile, 'utf8');
    const compiled = compileTsx(source, srcFile);
    let code = typeof compiled === 'string' ? compiled : compiled.code;

    for (const [spec, url] of Object.entries(IMPORT_MAP_ABS)) {
      const escaped = spec.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      code = code
        .replace(new RegExp(`(from\\s+['"])${escaped}(['"])`, 'g'), `$1${url}$2`)
        .replace(new RegExp(`(import\\(\\s*['"])${escaped}(['"]\\s*\\))`, 'g'), `$1${url}$2`);
    }
    code = code.replace(/(from\s+['"]\.[^'"]+)\.tsx?(['"])/g, '$1.mjs$2');
    code = code.replace(/(import\(\s*['"]\.[^'"]+)\.tsx?(['"]\s*\))/g, '$1.mjs$2');

    fs.writeFileSync(outFile, code, 'utf8');
  }
  return tmpDir;
}

test('demo/: legacy Order Ops files removed; all .tsx/.ts/.scss compile cleanly with 0 undefined tokens, 0 hardcoded colors, and 0 forbidden APIs', () => {
  const legacyPaths = [
    'dto/order.dto.ts',
    'store/orders.ts',
    'pages/overview.tsx',
    'pages/orders.tsx',
    'pages/order-detail.tsx',
    'pages/architecture.tsx',
  ];
  for (const rel of legacyPaths) {
    assert.equal(
      fs.existsSync(path.join(DEMO_DIR, rel)),
      false,
      `Legacy Order Ops file should be removed: demo/${rel}`,
    );
  }

  const tsFiles = walkFiles(DEMO_DIR).filter((f) => f.endsWith('.ts') || f.endsWith('.tsx'));
  assert.ok(tsFiles.length >= 13, `Expected flagship website TS/TSX files, found ${tsFiles.length}`);

  for (const file of tsFiles) {
    const src = fs.readFileSync(file, 'utf8');
    const rel = path.relative(ROOT_DIR, file);
    const out = compileTsx(src, file);
    const code = typeof out === 'string' ? out : out.code;
    assert.ok(code && code.length > 0, `Compiled output empty for ${rel}`);

    // Security & browser boundary checks (strip comments before scanning executable code)
    const executableCode = code.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
    assert.doesNotMatch(
      executableCode,
      /(\.\s*(innerHTML|outerHTML)\b|\bdangerouslySetInnerHTML\b)/,
      `${rel} must never assign or access innerHTML/outerHTML/dangerouslySetInnerHTML`,
    );
    assert.doesNotMatch(executableCode, /\b(eval\s*\(|new\s+Function\s*\()/, `${rel} must never use eval or new Function`);
    assert.doesNotMatch(executableCode, /from\s+['"]node:/, `${rel} must never import node:* built-ins`);
  }

  // SCSS compilation + 100% token purity + zero hardcoded colors
  const scssEntry = path.join(DEMO_DIR, 'styles.scss');
  const compiledScss = compileScss(fs.readFileSync(scssEntry, 'utf8'), scssEntry, {
    rootDir: DEMO_DIR,
  });
  assert.ok(compiledScss.css.length > 0);
  assert.doesNotMatch(compiledScss.css, /@mixin|@include|\$[a-z]/i);

  const definedTokens = new Set([...TOKENS_CSS.matchAll(/(--[a-z0-9-]+)\s*:/gi)].map((m) => m[1]));
  const referenced = [...compiledScss.css.matchAll(/var\(\s*(--[a-z0-9-]+)/gi)].map((m) => m[1]);
  const missing = [...new Set(referenced.filter((tok) => !definedTokens.has(tok)))];
  assert.deepEqual(missing, [], `demo/styles.scss references undefined tokens: ${missing.join(', ')}`);

  // Strip comments and verify zero hardcoded hex/rgb/hsl color literals
  const cssWithoutComments = compiledScss.css.replace(/\/\*[\s\S]*?\*\//g, '');
  assert.doesNotMatch(
    cssWithoutComments,
    /(#[0-9a-f]{3,8}\b|\brgba?\s*\(|\bhsla?\s*\()/i,
    'demo/styles.scss must not contain hardcoded hex/rgb/hsl color literals',
  );
  // Docs sidebars & TOC must be sticky grid items directly (no overflow:hidden breaking sticky)
  assert.match(cssWithoutComments, /\.nw-docs-sidebar\s*\{[^}]*position:\s*sticky/i);
  assert.match(cssWithoutComments, /\.nw-docs-toc\s*\{[^}]*position:\s*sticky/i);
  assert.doesNotMatch(cssWithoutComments, /\.nw-site\s*\{[^}]*overflow(?:-x)?:\s*hidden/i);
});

test('demo/: SSR renders Home, all 13 Docs, all 38 Components (30 Rc* + 8 Nc*), and all 5 Playground labs cleanly', async () => {
  const mirrorDir = buildCompiledDemoMirror();
  try {
    const appMod = await import(pathToFileURL(path.join(mirrorDir, 'app.mjs')).href);
    const docsMod = await import(pathToFileURL(path.join(mirrorDir, 'data/docs.mjs')).href);
    const compsMod = await import(pathToFileURL(path.join(mirrorDir, 'data/components-catalog.mjs')).href);
    const pkgsMod = await import(pathToFileURL(path.join(mirrorDir, 'data/packages.mjs')).href);
    const playgroundMod = await import(pathToFileURL(path.join(mirrorDir, 'pages/playground.mjs')).href);

    assert.equal(pkgsMod.NULWELD_PACKAGES.length, 12, 'Must document all 12 official packages');
    assert.equal(docsMod.DOC_ARTICLES.length, 13, 'Must include all 13 documentation guides');
    assert.equal(compsMod.COMPONENTS_CATALOG.length, 38, 'Must showcase all 38 Nulweld UI components (30 Rc* + 8 Nc*)');

    // 1. Home (`/`)
    const homeHtml = appMod.createDemoApp({ mode: 'memory', initialPath: '/', stylesHref: null }).renderToString();
    assert.ok(homeHtml.includes('Full-Stack Web.'), 'Home hero title missing');
    assert.ok(homeHtml.includes('Zero Dependencies.'), 'Home hero accent missing');
    assert.ok(homeHtml.includes('npx nulweld init my-app'), 'Home quickstart command missing');
    assert.ok(homeHtml.includes('@nulweld/web'), 'Home package grid missing @nulweld/web');
    assert.ok(homeHtml.includes('@nulweld/orm'), 'Home package grid missing @nulweld/orm');
    assert.ok(homeHtml.includes('nw-tok-kw'), 'Syntax-highlighted CodeBlock span tokens missing');
    assert.ok(homeHtml.includes('50%'), 'Home hero cluster scaler must start at 6 replicas (50%)');
    assert.ok(
      homeHtml.includes('rc-progress-bar-primary'),
      'Home hero cluster scaler at 6 replicas (50%) must render healthy primary progress bar',
    );
    assert.doesNotMatch(homeHtml, /<a\b[^>]*>\s*<button\b/i, 'Home must not nest <button> inside <a>');

    const decodeBasicEntities = (html) =>
      html.replaceAll('&amp;', '&').replaceAll('&lt;', '<').replaceAll('&gt;', '>');

    // 2. Docs (`/docs` & `/docs/:slug` for all 8 guides)
    for (const article of docsMod.DOC_ARTICLES) {
      const rawDocHtml = appMod
        .createDemoApp({ mode: 'memory', initialPath: `/docs/${article.slug}`, stylesHref: null })
        .renderToString();
      assert.doesNotMatch(rawDocHtml, /<a\b[^>]*>\s*<button\b/i, `/docs/${article.slug} must not nest <button> inside <a>`);
      const docHtml = decodeBasicEntities(rawDocHtml);
      assert.ok(docHtml.includes(article.title), `SSR failed for /docs/${article.slug}`);
    }
    const gettingStartedHtml = appMod
      .createDemoApp({ mode: 'memory', initialPath: '/docs/getting-started', stylesHref: null })
      .renderToString();
    assert.ok(
      gettingStartedHtml.includes('<code class="nw-inline-code">npm run audit</code>'),
      'Docs callouts must render backticked inline code as <code class="nw-inline-code"> without raw backticks',
    );
    assert.equal(gettingStartedHtml.includes('`npm run audit`'), false);
    const coreDocHtml = decodeBasicEntities(
      appMod
        .createDemoApp({ mode: 'memory', initialPath: '/docs/core-signals', stylesHref: null })
        .renderToString(),
    );
    assert.ok(coreDocHtml.includes('ErrorBoundary'), 'core-signals doc must cover ErrorBoundary');
    assert.ok(coreDocHtml.includes('createId'), 'core-signals doc must cover createId');
    assert.ok(coreDocHtml.includes('inject('), 'core-signals doc must cover inject()');
    assert.ok(coreDocHtml.includes('Portal'), 'core-signals doc must cover Portal');
    assert.ok(coreDocHtml.includes('<Show'), 'core-signals doc must cover Show');
    assert.ok(coreDocHtml.includes('<For'), 'core-signals doc must cover For');

    // Verify Middleware, Custom Guards, Pipes & Exception Filters guide + embedded simulator
    const pipelineDocHtml = decodeBasicEntities(
      appMod
        .createDemoApp({ mode: 'memory', initialPath: '/docs/middleware-guards-pipeline', stylesHref: null })
        .renderToString(),
    );
    assert.ok(pipelineDocHtml.includes('TenantHeaderGuard'), 'Pipeline doc must cover custom TenantHeaderGuard');
    assert.ok(pipelineDocHtml.includes('FeatureFlagGuard'), 'Pipeline doc must cover custom FeatureFlagGuard');
    assert.ok(pipelineDocHtml.includes('EnvelopeInterceptor'), 'Pipeline doc must cover async onion interceptors');
    assert.ok(pipelineDocHtml.includes('7-Stage Execution Trace'), 'Pipeline doc must embed live PipelineSimulatorLab');

    const diDocHtml = decodeBasicEntities(
      appMod
        .createDemoApp({ mode: 'memory', initialPath: '/docs/frontend-di-plugins', stylesHref: null })
        .renderToString(),
    );
    assert.ok(diDocHtml.includes('CartStore'), 'frontend-di-plugins doc must cover @Injectable() stores');
    assert.ok(diDocHtml.includes('createContext'), 'frontend-di-plugins doc must cover createContext()');
    assert.ok(diDocHtml.includes('Scoped createContext() / getContext() Live'), 'frontend-di-plugins doc must embed FrontendDiMiniDemo');

    // 3. Components overview (`/components`) + ALL 38 detail routes (non-interactive overview cards, zero nested button-in-a)
    const rawOverviewHtml = appMod
      .createDemoApp({ mode: 'memory', initialPath: '/components', stylesHref: null })
      .renderToString();
    assert.doesNotMatch(rawOverviewHtml, /<a\b[^>]*>\s*<button\b/i, '/components overview must not nest <button> inside <a>');
    assert.ok(rawOverviewHtml.includes('nw-stretched-link'), '/components cards must stretch the card link over the whole card');
    assert.ok(rawOverviewHtml.includes('inert'), '/components preview stages must be non-interactive (inert)');
    const compsOverviewHtml = decodeBasicEntities(rawOverviewHtml);
    assert.ok(compsOverviewHtml.includes('Nulweld UI Components'));
    for (const comp of compsMod.COMPONENTS_CATALOG) {
      assert.ok(
        compsOverviewHtml.includes(comp.title),
        `Components overview missing component card: ${comp.title}`,
      );
      const detailHtml = decodeBasicEntities(
        appMod
          .createDemoApp({ mode: 'memory', initialPath: `/components/${comp.slug}`, stylesHref: null })
          .renderToString(),
      );
      assert.ok(detailHtml.includes(comp.title), `Detail SSR failed for /components/${comp.slug}`);
      assert.ok(detailHtml.includes('Props & Events API'), `Props API table missing on /components/${comp.slug}`);
    }

    // 4. All 6 newer Rc* + all 8 new Nc* component detail pages render their exact host tags in SSR
    const expectedHosts = [
      ['autocomplete', '<rc-autocomplete'],
      ['datepicker', '<rc-datepicker'],
      ['file-upload', '<rc-file-upload'],
      ['infinite-scroll', '<rc-infinite-scroll'],
      ['tree', '<rc-tree'],
      ['virtual-scroll', '<rc-virtual-scroll-viewport'],
      ['breadcrumb', '<nc-breadcrumb'],
      ['popover', '<nc-popover'],
      ['skeleton', '<nc-skeleton'],
      ['avatar', '<nc-avatar'],
      ['stepper', '<nc-stepper'],
      ['divider', '<nc-divider'],
      ['empty-state', '<nc-empty-state'],
    ];
    for (const [slug, hostTag] of expectedHosts) {
      const html = appMod
        .createDemoApp({ mode: 'memory', initialPath: `/components/${slug}`, stylesHref: null })
        .renderToString();
      assert.ok(
        html.includes(hostTag),
        `/components/${slug} SSR output must include host element ${hostTag}`,
      );
    }
    for (const formSlug of ['input', 'select', 'autocomplete', 'datepicker', 'checkbox']) {
      const html = appMod
        .createDemoApp({ mode: 'memory', initialPath: `/components/${formSlug}`, stylesHref: null })
        .renderToString();
      assert.doesNotMatch(
        html,
        /\brc-(input|select|datepicker|checkbox)-primary\b/,
        `/components/${formSlug} SSR must not emit invalid rc-*-primary class`,
      );
    }
    const alertSsrHtml = appMod
      .createDemoApp({ mode: 'memory', initialPath: '/components/alert', stylesHref: null })
      .renderToString();
    assert.ok(alertSsrHtml.includes('rc-alert-subtle'), '/components/alert SSR must emit default subtle variant');
    assert.ok(alertSsrHtml.includes('rc-alert-info'), '/components/alert SSR must emit default info status');

    // 5. Playground (`/playground` across all 5 tabs) & real @nulweld/schema DTO validation
    for (const [tab, expectedText] of [
      ['signals', '<svg'],
      ['schema', 'DeploymentSpecDto'],
      ['pipeline', '7-Stage Execution Trace'],
      ['tokens', '--color-primary-default'],
      ['architecture', '@nulweld/server'],
    ]) {
      const rawTabHtml = appMod
        .createDemoApp({ mode: 'memory', initialPath: `/playground?tab=${tab}`, stylesHref: null })
        .renderToString();
      assert.doesNotMatch(rawTabHtml, /<a\b[^>]*>\s*<button\b/i, `/playground?tab=${tab} must not nest <button> inside <a>`);
      const tabHtml = decodeBasicEntities(rawTabHtml);
      assert.ok(tabHtml.includes('Interactive Playground'));
      assert.ok(tabHtml.includes(expectedText), `Playground tab "${tab}" missing expected content "${expectedText}"`);
    }
    const notFoundHtml = appMod
      .createDemoApp({ mode: 'memory', initialPath: '/does-not-exist', stylesHref: null })
      .renderToString();
    assert.doesNotMatch(notFoundHtml, /<a\b[^>]*>\s*<button\b/i, '404 page must not nest <button> inside <a>');

    const badDto = plainToInstance(playgroundMod.DeploymentSpecDto, {
      serviceName: 'x',
      ownerEmail: 'invalid',
      tier: 'unknown',
      replicas: 999,
    });
    const badErrs = await validate(badDto);
    assert.ok(badErrs.length >= 4, 'DeploymentSpecDto should reject invalid fields');

    const goodDto = plainToInstance(playgroundMod.DeploymentSpecDto, {
      serviceName: '  payments-gateway  ',
      ownerEmail: 'ops@nulweld.dev',
      tier: 'production',
      replicas: '8',
    });
    assert.deepEqual(await validate(goodDto), []);
    assert.equal(goodDto.serviceName, 'payments-gateway');
    assert.equal(goodDto.replicas, 8);
  } finally {
    fs.rmSync(mirrorDir, { recursive: true, force: true });
  }
});

test('demo/: Mock-DOM verifies EN/DE/HR aria-pressed switcher, Light/Dark theme toggle, and Ctrl+K Quick Search modal', async () => {
  const mirrorDir = buildCompiledDemoMirror();
  try {
    const appMod = await import(pathToFileURL(path.join(mirrorDir, 'app.mjs')).href);

    await withMockDOM(async ({ document }) => {
      const appRoot = document.createElement('div');
      appRoot.setAttribute('id', 'app');
      document.body.appendChild(appRoot);

      const winListeners = new Map();
      const scrollCalls = [];
      const prevWindow = globalThis.window;
      globalThis.window = /** @type {any} */ ({
        location: { pathname: '/', search: '', hash: '', href: 'http://localhost:3000/' },
        history: { pushState() {}, replaceState() {} },
        scrollTo(opts) {
          scrollCalls.push(opts);
        },
        addEventListener(type, fn) {
          if (!winListeners.has(type)) winListeners.set(type, new Set());
          winListeners.get(type).add(fn);
        },
        removeEventListener(type, fn) {
          winListeners.get(type)?.delete(fn);
        },
        dispatchEvent(ev) {
          for (const fn of winListeners.get(ev.type) || []) fn(ev);
        },
      });

      try {
        const app = appMod.createDemoApp({ mode: 'memory', initialPath: '/', stylesHref: null });
        app.mount(appRoot);

        // 1. i18n EN/DE/HR switcher with aria-pressed="true"/"false"
        const getLangBtns = () => {
          const rightBar = appRoot.querySelector('.nw-navbar-right');
          assert.ok(rightBar, 'Navbar right container must exist');
          return rightBar.querySelectorAll('.nw-lang-btn');
        };
        let langBtns = getLangBtns();
        assert.equal(langBtns.length, 3, 'Expected EN, DE, HR language buttons');
        assert.equal(langBtns[0].getAttribute('aria-pressed'), 'true');
        assert.equal(langBtns[1].getAttribute('aria-pressed'), 'false');
        assert.equal(langBtns[2].getAttribute('aria-pressed'), 'false');

        // Switch to German (DE)
        langBtns[1].dispatchEvent({ type: 'click' });
        langBtns = getLangBtns();
        assert.equal(langBtns[0].getAttribute('aria-pressed'), 'false');
        assert.equal(langBtns[1].getAttribute('aria-pressed'), 'true');
        assert.ok(appRoot.textContent.includes('Null Abhängigkeiten.'), 'UI should translate reactively to DE');

        // Switch back to English (EN)
        langBtns[0].dispatchEvent({ type: 'click' });
        assert.ok(appRoot.textContent.includes('Zero Dependencies.'));

        // 2. Focusable 0 deps badge
        const zeroDepsBadge = appRoot.querySelector(
          (el) => el.localName === 'rc-badge' && el.getAttribute('tabindex') === '0',
        );
        assert.ok(zeroDepsBadge, 'Zero-deps tooltip badge must be keyboard-focusable (tabindex="0")');

        // 3. Light / Dark theme toggle preserves active showcase tab & visible code panel (server/releases.controller.ts)
        const getShowcaseState = () => {
          const card = appRoot.querySelector('.nw-showcase-card');
          assert.ok(card, 'Home showcase card must exist');
          const activeBtn = card.querySelector('button[aria-selected="true"]');
          const backendBtn = card.querySelectorAll('button[role="tab"]')[2];
          const codeTitle = card.querySelector('.nw-code-title');
          return {
            activeText: activeBtn?.textContent ?? '',
            backendSelected: backendBtn?.getAttribute('aria-selected') ?? '',
            codeTitle: codeTitle?.textContent ?? '',
          };
        };

        assert.equal(getShowcaseState().codeTitle, 'web/release-workbench.tsx');
        const showcaseTabs = appRoot.querySelector('.nw-showcase-card').querySelectorAll('button[role="tab"]');
        assert.equal(showcaseTabs.length, 6, 'Home showcase must render all 6 full-stack tabs');
        showcaseTabs[2].dispatchEvent({ type: 'click' });

        let showcaseState = getShowcaseState();
        assert.equal(showcaseState.activeText, 'Backend Controller', 'Selecting Backend Controller tab should activate it');
        assert.equal(showcaseState.backendSelected, 'true', 'Backend Controller tab must have aria-selected="true"');
        assert.equal(
          showcaseState.codeTitle,
          'server/releases.controller.ts',
          'Selecting Backend Controller tab must display server/releases.controller.ts',
        );

        const themeBtn = appRoot.querySelector('.nw-theme-toggle');
        assert.ok(themeBtn, 'Theme toggle button must exist in navbar');
        themeBtn.dispatchEvent({ type: 'click' });
        assert.ok(
          document.documentElement.classList.contains('rc-theme-dark'),
          'Clicking theme toggle must switch documentElement to .rc-theme-dark',
        );
        showcaseState = getShowcaseState();
        assert.equal(showcaseState.activeText, 'Backend Controller', 'Toggling Dark theme must NOT reset selected tab');
        assert.equal(showcaseState.backendSelected, 'true', 'Backend Controller must keep aria-selected="true" in Dark theme');
        assert.equal(
          showcaseState.codeTitle,
          'server/releases.controller.ts',
          'Toggling Dark theme must keep server/releases.controller.ts visible (not web/release-workbench.tsx)',
        );

        themeBtn.dispatchEvent({ type: 'click' });
        assert.ok(
          document.documentElement.classList.contains('rc-theme-default'),
          'Clicking theme toggle again must restore .rc-theme-default',
        );
        showcaseState = getShowcaseState();
        assert.equal(showcaseState.activeText, 'Backend Controller', 'Toggling back to Light theme must preserve selected tab');
        assert.equal(showcaseState.backendSelected, 'true', 'Backend Controller must keep aria-selected="true" in Light theme');
        assert.equal(
          showcaseState.codeTitle,
          'server/releases.controller.ts',
          'Toggling back to Light theme must keep server/releases.controller.ts visible',
        );

        // Verify locale switch preserves Backend Controller code panel
        getLangBtns()[1].dispatchEvent({ type: 'click' });
        assert.equal(getShowcaseState().backendSelected, 'true');
        assert.equal(getShowcaseState().codeTitle, 'server/releases.controller.ts');
        getLangBtns()[0].dispatchEvent({ type: 'click' });
        assert.equal(getShowcaseState().backendSelected, 'true');
        assert.equal(getShowcaseState().codeTitle, 'server/releases.controller.ts');

        // Verify SPA route navigation calls window.scrollTo({ top: 0, left: 0 }) AND round-trip back to / preserves showcase tab
        const scrollCountBefore = scrollCalls.length;
        const docsNavLink = appRoot.querySelectorAll('.nw-nav-link').find((a) => a.getAttribute('href') === '/docs');
        assert.ok(docsNavLink, 'Docs nav link must exist');
        docsNavLink.dispatchEvent({ type: 'click', button: 0, preventDefault() {} });
        await new Promise((r) => setTimeout(r, 15));
        assert.ok(
          scrollCalls.length > scrollCountBefore,
          'Navigating to a new SPA route must call window.scrollTo({ top: 0, left: 0 })',
        );
        assert.deepEqual(scrollCalls[scrollCalls.length - 1], { top: 0, left: 0 });

        const brandLink = appRoot.querySelector('.nw-brand');
        assert.ok(brandLink, 'Brand home link must exist');
        brandLink.dispatchEvent({ type: 'click', button: 0, preventDefault() {} });
        await new Promise((r) => setTimeout(r, 15));
        showcaseState = getShowcaseState();
        assert.equal(showcaseState.backendSelected, 'true', 'Returning to / must preserve Backend Controller tab');
        assert.equal(showcaseState.codeTitle, 'server/releases.controller.ts');

        // 4. Ctrl+K Quick Search modal opens, filters, traps focus, restores focus, scrolls active option, and closes cleanly (M-45)
        assert.equal(appRoot.querySelector('.nw-search-modal'), null, 'Search modal should start closed');
        const triggerBtn = appRoot.querySelector('.nw-search-trigger');
        assert.ok(triggerBtn, 'Header Quick Search trigger button must exist');
        triggerBtn.focus();
        assert.equal(document.activeElement, triggerBtn);

        globalThis.window.dispatchEvent({
          type: 'keydown',
          key: 'k',
          ctrlKey: true,
          preventDefault() {},
        });
        const modal = appRoot.querySelector('.nw-search-modal');
        assert.ok(modal, 'Pressing Ctrl+K must open the Quick Search modal');

        const searchInput = modal.querySelector('.nw-search-input');
        assert.ok(searchInput, 'Quick Search input must be rendered');
        assert.equal(searchInput.getAttribute('role'), 'combobox');
        assert.equal(searchInput.getAttribute('aria-expanded'), 'true');
        assert.equal(searchInput.getAttribute('aria-autocomplete'), 'list');
        assert.equal(document.activeElement, searchInput, 'Opening Quick Search must focus the search input');

        // ArrowDown / ArrowUp calls scrollIntoView({ block: 'nearest' }) on active result
        const initialResults = modal.querySelectorAll('.nw-search-item');
        assert.ok(initialResults.length >= 2, 'Starter results must include at least 2 items');
        const scrolledItems = [];
        for (const el of initialResults) {
          el.scrollIntoView = (opts) => scrolledItems.push({ id: el.getAttribute('id'), opts });
        }
        searchInput.dispatchEvent({ type: 'keydown', key: 'ArrowDown' });
        assert.equal(scrolledItems.length, 1);
        assert.equal(scrolledItems[0].id, initialResults[1].getAttribute('id'));
        assert.deepEqual(scrolledItems[0].opts, { block: 'nearest' });

        // Tab / Shift+Tab focus trapping inside modal dialog
        const lastResult = initialResults[initialResults.length - 1];
        lastResult.focus();
        assert.equal(document.activeElement, lastResult);
        lastResult.dispatchEvent({ type: 'keydown', key: 'Tab', shiftKey: false });
        assert.equal(document.activeElement, searchInput, 'Tab on last modal focusable must wrap to first focusable');

        searchInput.dispatchEvent({ type: 'keydown', key: 'Tab', shiftKey: true });
        assert.equal(document.activeElement, lastResult, 'Shift+Tab on first modal focusable must wrap to last focusable');

        searchInput.value = 'datepicker';
        searchInput.dispatchEvent({ type: 'input', target: searchInput });

        const items = modal.querySelectorAll('.nw-search-item');
        assert.ok(items.length >= 1, 'Filtering by "datepicker" must yield matching results');
        assert.ok(items[0].textContent.includes('Datepicker'));

        // Escape closes modal and restores focus to previously focused trigger button
        searchInput.dispatchEvent({ type: 'keydown', key: 'Escape', preventDefault() {} });
        assert.equal(appRoot.querySelector('.nw-search-modal'), null, 'Escape must close Quick Search modal');
        assert.equal(document.activeElement, triggerBtn, 'Closing via Escape must restore focus to trigger');

        // Backdrop click closes modal and restores focus
        triggerBtn.dispatchEvent({ type: 'click' });
        const backdrop = appRoot.querySelector('.nw-search-backdrop');
        assert.ok(backdrop);
        backdrop.dispatchEvent({ type: 'click', target: backdrop });
        assert.equal(appRoot.querySelector('.nw-search-modal'), null, 'Backdrop click must close modal');
        assert.equal(document.activeElement, triggerBtn, 'Closing via backdrop click must restore focus to trigger');

        // Close ESC button closes modal and restores focus
        triggerBtn.dispatchEvent({ type: 'click' });
        const escBtn = appRoot.querySelector('.nw-search-esc');
        assert.ok(escBtn);
        escBtn.dispatchEvent({ type: 'click' });
        assert.equal(appRoot.querySelector('.nw-search-modal'), null, 'ESC button must close modal');
        assert.equal(document.activeElement, triggerBtn, 'Closing via ESC button must restore focus to trigger');

        // Open again via header trigger button and navigate with Enter (activeIdx reset to 0 in openSearch)
        triggerBtn.dispatchEvent({ type: 'click' });
        const modal2 = appRoot.querySelector('.nw-search-modal');
        assert.ok(modal2, 'Clicking Quick Search trigger must open modal');
        const input2 = modal2.querySelector('.nw-search-input');
        input2.value = 'virtual-scroll';
        input2.dispatchEvent({ type: 'input', target: input2 });
        input2.dispatchEvent({ type: 'keydown', key: 'Enter', preventDefault() {} });
        assert.equal(appRoot.querySelector('.nw-search-modal'), null, 'Enter must navigate and close modal');

        // Rejected router.push() inside SearchModal.selectEntry must NOT produce an unhandledRejection
        const searchModalSrc = fs.readFileSync(path.join(DEMO_DIR, 'components', 'search-modal.tsx'), 'utf8');
        assert.match(searchModalSrc, /\.catch\(\(\)\s*=>\s*\{\}\)/, 'SearchModal router.push promise must attach .catch()');
        assert.doesNotMatch(
          searchModalSrc,
          /afterViewChecked\s*\(\)\s*\{[^}]*activeIdx\s*=/,
          'afterViewChecked() must not write activeIdx signal',
        );

        app.unmount();

        // 5. RcFileUpload workbench: removing items while "Simulate error state" is ON never duplicates/persists f-err
        const fuRoot = document.createElement('div');
        document.body.appendChild(fuRoot);
        const fuApp = appMod.createDemoApp({ mode: 'memory', initialPath: '/components/file-upload', stylesHref: null });
        fuApp.mount(fuRoot);
        const fuToggles = fuRoot.querySelectorAll('rc-toggle');
        const errToggle = fuToggles[1];
        assert.ok(errToggle, 'Simulate error state toggle must exist');
        errToggle.dispatchEvent({ type: 'click' });
        assert.equal(fuRoot.querySelectorAll('.rc-file-upload-item').length, 3);
        // Remove first sample item while error state is ON -> should have 2 items (1 sample + 1 f-err), no duplicate f-err
        const fuItems1 = fuRoot.querySelectorAll('.rc-file-upload-item');
        fuItems1[0].querySelector('button').dispatchEvent({ type: 'click' });
        assert.equal(fuRoot.querySelectorAll('.rc-file-upload-item').length, 2);
        // Remove f-err itself -> should clear simulated error state cleanly, leaving 1 sample item
        const fuItems2 = fuRoot.querySelectorAll('.rc-file-upload-item');
        fuItems2[1].querySelector('button').dispatchEvent({ type: 'click' });
        assert.equal(fuRoot.querySelectorAll('.rc-file-upload-item').length, 1);
        assert.equal(fuRoot.textContent.includes('oversized-bundle.zip'), false);
        fuApp.unmount();

        // 6. RcAlert workbench: closing alert shows "Restore Alert" button and restores cleanly
        const alRoot = document.createElement('div');
        document.body.appendChild(alRoot);
        const alApp = appMod.createDemoApp({ mode: 'memory', initialPath: '/components/alert', stylesHref: null });
        alApp.mount(alRoot);
        const closableToggle = alRoot.querySelector('rc-toggle');
        assert.ok(closableToggle, 'closable toggle must exist');
        closableToggle.dispatchEvent({ type: 'click' });
        const closeAlertBtn = alRoot.querySelector('rc-alert')?.querySelector('button');
        assert.ok(closeAlertBtn, 'Closable RcAlert must render close button');
        closeAlertBtn.dispatchEvent({ type: 'click' });
        const restoreBtn = alRoot.querySelectorAll('button').find((b) => b.textContent.includes('Restore Alert'));
        assert.ok(restoreBtn, 'Dismissed alert workbench must show Restore Alert button');
        restoreBtn.dispatchEvent({ type: 'click' });
        assert.ok(alRoot.querySelector('rc-alert'), 'Clicking Restore Alert must restore RcAlert');
        alApp.unmount();

        // 7. Playground client DOM mount: SignalsDagLab effect() must not infinite-loop and tab switching works cleanly
        const pgRoot = document.createElement('div');
        document.body.appendChild(pgRoot);
        const pgApp = appMod.createDemoApp({ mode: 'memory', initialPath: '/playground', stylesHref: null });
        pgApp.mount(pgRoot);
        assert.ok(pgRoot.textContent.includes('Diamond Dependency Graph'), 'Playground Signals DAG lab must mount cleanly');
        assert.ok(pgRoot.textContent.includes('[run #1]'), 'SignalsDagLab must record initial effect run without infinite loop');

        const schemaTab = pgRoot
          .querySelectorAll('button')
          .find((b) => b.getAttribute('role') === 'tab' && b.textContent.includes('Schema'));
        assert.ok(schemaTab, 'Playground Schema tab button must exist');
        schemaTab.dispatchEvent({ type: 'click' });
        await new Promise((r) => setTimeout(r, 15));
        assert.equal(schemaTab.getAttribute('aria-selected'), 'true', 'Switching to Schema tab must stay selected');
        assert.ok(pgRoot.textContent.includes('DeploymentSpecDto'), 'Schema tab content must render after switching');

        // Switch to Pipeline & Guards Simulator tab and verify interactive guard blocking
        const pipeTab = pgRoot
          .querySelectorAll('button')
          .find((b) => b.getAttribute('role') === 'tab' && b.textContent.includes('Pipeline'));
        assert.ok(pipeTab, 'Playground Pipeline tab button must exist');
        pipeTab.dispatchEvent({ type: 'click' });
        await new Promise((r) => setTimeout(r, 15));
        assert.ok(pgRoot.textContent.includes('HTTP 201 Created'), 'Default valid charge preset must succeed with 201');
        // Toggle FeatureFlagGuard OFF -> must block with 403 Forbidden RFC 9457
        const pipeToggles = pgRoot.querySelectorAll('rc-toggle');
        assert.ok(pipeToggles.length >= 2, 'Pipeline simulator must expose feature flag and envelope toggles');
        pipeToggles[0].dispatchEvent({ type: 'click' });
        assert.ok(pgRoot.textContent.includes('HTTP 403 Forbidden'), 'Disabling FeatureFlagGuard must trigger 403 Forbidden');
        pgApp.unmount();

        // 8. NcDrawer detail workbench opens native <dialog.nc-drawer-native> on click and closes cleanly
        const drRoot = document.createElement('div');
        document.body.appendChild(drRoot);
        const drApp = appMod.createDemoApp({ mode: 'memory', initialPath: '/components/drawer', stylesHref: null });
        drApp.mount(drRoot);
        assert.equal(drRoot.querySelector('dialog.nc-drawer-native'), null);
        const openDrawerBtn = drRoot.querySelectorAll('button').find((b) => b.textContent.includes('Open right Drawer'));
        assert.ok(openDrawerBtn, 'NcDrawer workbench must render Open button');
        openDrawerBtn.dispatchEvent({ type: 'click' });
        assert.ok(drRoot.querySelector('dialog.nc-drawer-native'), 'Clicking Open button must mount NcDrawer dialog');
        const closeDrawerBtn = drRoot.querySelector('.nc-drawer-close-btn');
        assert.ok(closeDrawerBtn);
        closeDrawerBtn.dispatchEvent({ type: 'click' });
        assert.equal(drRoot.querySelector('dialog.nc-drawer-native'), null, 'Clicking close button must dismiss NcDrawer');
        drApp.unmount();
      } finally {
        if (prevWindow === undefined) delete globalThis.window;
        else globalThis.window = prevWindow;
      }
    });
  } finally {
    fs.rmSync(mirrorDir, { recursive: true, force: true });
  }
});
