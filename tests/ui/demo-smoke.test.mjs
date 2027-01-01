import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { compileTsx } from '../../packages/cli/tsx-compiler.mjs';
import { compileScss } from '../../packages/cli/scss-compiler.mjs';
import { extractImportSpecifiers } from '../../packages/cli/lib/lexer.mjs';
import { h, renderToString } from '../../packages/core/index.js';
import { ROUTER_TOKEN } from '../../packages/router/index.js';
import { plainToInstance, validate } from '../../packages/schema/index.js';
import { generateLlmsTxt } from '../../scripts/generate-llms-txt.mjs';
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
  '@nulweld/components': pathToFileURL(path.join(ROOT_DIR, 'packages/components/index.js')).href,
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

    // Security & browser boundary checks (lexer-backed import check avoids comment/string false positives)
    const executableCode = code.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
    assert.doesNotMatch(
      executableCode,
      /(\.\s*(innerHTML|outerHTML)\b|\bdangerouslySetInnerHTML\b)/,
      `${rel} must never assign or access innerHTML/outerHTML/dangerouslySetInnerHTML`,
    );
    assert.doesNotMatch(executableCode, /\b(eval\s*\(|new\s+Function\s*\()/, `${rel} must never use eval or new Function`);
    const nodeImports = extractImportSpecifiers(code).filter((imp) => imp.specifier.startsWith('node:'));
    assert.deepEqual(
      nodeImports.map((imp) => imp.specifier),
      [],
      `${rel} must never import node:* built-ins`,
    );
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

  // M-12 & L-11: Demo header overflow safeguards, tooltip host hiding on mobile & dead CSS removal
  assert.match(
    cssWithoutComments,
    /\.nw-brand-version\s*\{[^}]*white-space:\s*nowrap/i,
    '.nw-brand-version must keep semver strings on a single line',
  );
  assert.match(
    cssWithoutComments,
    /\.nw-brand-version\s*\{[^}]*flex-shrink:\s*0/i,
    '.nw-brand-version must not shrink/collapse inside .nw-brand',
  );
  assert.match(
    cssWithoutComments,
    /@media\s*\(max-width:\s*420px\)\s*\{[^@]*\.nw-brand-version\s*\{[^}]*display:\s*none/i,
    '.nw-brand-version must hide on narrow mobile screens (<= 420px)',
  );
  assert.match(
    cssWithoutComments,
    /@media\s*\(max-width:\s*620px\)\s*\{[^@]*\.nw-npm-tooltip\s*\{[^}]*display:\s*none/i,
    '.nw-npm-tooltip host flex item must hide below $bp-mobile (620px) so no phantom flex gap remains',
  );
  assert.match(
    cssWithoutComments,
    /@media\s*\(max-width:\s*620px\)\s*\{[^@]*\.nw-navbar-inner\s*\{[^}]*padding:\s*0\s+var\(--spacing-sm\)/i,
    '.nw-navbar-inner must tighten horizontal padding below $bp-mobile',
  );
  assert.match(
    cssWithoutComments,
    /@media\s*\(max-width:\s*620px\)\s*\{[^@]*\.nw-navbar-right\s*\{[^}]*gap:\s*var\(--spacing-xs\)/i,
    '.nw-navbar-right must tighten flex gap below $bp-mobile',
  );
  assert.match(
    cssWithoutComments,
    /@media\s*\(max-width:\s*1120px\)\s*\{[^@]*\.nw-search-trigger-keys\s*\{[^}]*display:\s*none/i,
    '.nw-search-trigger-keys must hide below $bp-desktop (1120px) to prevent 901px-1120px clipping',
  );
  assert.match(
    cssWithoutComments,
    /@media\s*\(max-width:\s*1120px\)\s*\{[^@]*\.nw-theme-toggle\s*\{[^}]*padding:\s*0;[^}]*width:\s*var\(--button-sm-height\)/i,
    '.nw-theme-toggle must compact to icon-only square dimensions below $bp-desktop (1120px)',
  );
  assert.doesNotMatch(
    cssWithoutComments,
    /nc-badge\[tabindex=['"]?0['"]?\]/i,
    'Dead .nw-navbar-right nc-badge[tabindex="0"] rule (L-11) must be removed',
  );
});

test('demo/: SSR renders Home, all 17 Docs (Start/Workspace/Frontend/Backend/Full-Stack/Operations), all 38 Nulweld Components (Nc*), and all 5 Playground labs cleanly', async () => {
  const mirrorDir = buildCompiledDemoMirror();
  try {
    const appMod = await import(pathToFileURL(path.join(mirrorDir, 'app.mjs')).href);
    const docsMod = await import(pathToFileURL(path.join(mirrorDir, 'data/docs.mjs')).href);
    const compsMod = await import(pathToFileURL(path.join(mirrorDir, 'data/components-catalog.mjs')).href);
    const pkgsMod = await import(pathToFileURL(path.join(mirrorDir, 'data/packages.mjs')).href);
    const playgroundMod = await import(pathToFileURL(path.join(mirrorDir, 'pages/playground.mjs')).href);

    assert.equal(pkgsMod.NULWELD_PACKAGES.length, 12, 'Must document all 12 official packages');
    assert.deepEqual(
      docsMod.DOC_CATEGORIES,
      ['Start', 'Workspace', 'Frontend', 'Backend', 'Full-Stack', 'Operations'],
      'Docs sidebar must expose dedicated Workspace and Backend categories alongside Frontend and Full-Stack',
    );
    assert.equal(docsMod.DOC_ARTICLES.length, 17, 'Must include all 17 documentation guides');
    assert.equal(compsMod.COMPONENTS_CATALOG.length, 38, 'Must showcase all 38 Nulweld Components (Nc*)');

    const renderRouteSsr = async (routePath, extraOpts = {}) => {
      const app = appMod.createDemoApp({ mode: 'memory', initialPath: routePath, stylesHref: null, ...extraOpts });
      const doc = await app.renderDocument();
      return doc;
    };

    // 1. Home (`/`) — Dark default, full SEO head, live flow, Bento, and comparison matrix
    const homeDoc = await renderRouteSsr('/', { siteUrl: 'https://nulweld.dev' });
    const homeHtml = homeDoc.html;
    assert.equal(homeDoc.status, 200);
    assert.equal(homeDoc.htmlAttrs.class, 'nc-theme-dark', 'Website must default to Dark theme (.nc-theme-dark)');
    assert.equal(homeDoc.htmlAttrs.lang, 'en');
    assert.ok(homeDoc.head.includes('<title>Nulweld — Full-Stack Web. Zero Dependencies.</title>'));
    assert.ok(homeDoc.head.includes('rel="canonical" href="https://nulweld.dev/"'));
    assert.ok(homeDoc.head.includes('property="og:image" content="https://nulweld.dev/og-image.png"'));
    assert.ok(homeDoc.head.includes('application/ld+json'));
    assert.ok(homeHtml.includes('Full-Stack Web.'), 'Home hero title missing');
    assert.ok(homeHtml.includes('Zero Dependencies.'), 'Home hero accent missing');
    assert.ok(homeHtml.includes('npx nulweld init my-app'), 'Home quickstart command missing');
    assert.ok(homeHtml.includes('nw-flow-shell'), 'Home interactive full-stack dataflow missing');
    assert.ok(homeHtml.includes('nw-bento-grid'), 'Home asymmetric Bento grid missing');
    assert.ok(homeHtml.includes('nw-compare-table'), 'Home zero-dep comparison table missing');
    assert.ok(homeHtml.includes('@nulweld/web'), 'Home package grid missing @nulweld/web');
    assert.ok(homeHtml.includes('@nulweld/orm'), 'Home package grid missing @nulweld/orm');
    assert.ok(homeHtml.includes('Workspace &amp; Shared Libs'), 'Home Bento must highlight Workspace & Shared Libs');
    assert.ok(homeHtml.includes('Standalone Backend'), 'Home Bento must highlight Standalone Backend');
    assert.ok(homeHtml.includes('--preset backend'), 'Home must showcase standalone --preset backend');
    assert.ok(homeHtml.includes('nw-tok-kw'), 'Syntax-highlighted CodeBlock span tokens missing');
    assert.ok(homeHtml.includes('50%'), 'Home hero cluster scaler must start at 6 replicas (50%)');
    assert.ok(
      homeHtml.includes('nc-progress-bar-primary'),
      'Home hero cluster scaler at 6 replicas (50%) must render healthy primary progress bar',
    );
    assert.ok(
      homeHtml.includes('@Component') && homeHtml.includes('extends') && homeHtml.includes('ClusterScaler'),
      'Home hero preview must showcase class-based @Component approach first by default',
    );
    assert.doesNotMatch(homeHtml, /<a\b[^>]*>\s*<button\b/i, 'Home must not nest <button> inside <a>');
    assert.doesNotMatch(
      homeHtml,
      /<header\b[\s\S]*?<a\b[^>]*\bhref="\/docs"[^>]*>[\s\S]*?<\/header>/i,
      'L-15: Header must not emit 301 redirect link <a href="/docs">',
    );
    assert.match(
      homeHtml,
      /<header\b[\s\S]*?<a\b[^>]*\bhref="\/docs\/getting-started"[^>]*>[\s\S]*?<\/header>/i,
      'L-15: Header must link directly to /docs/getting-started',
    );

    const decodeBasicEntities = (html) =>
      html.replaceAll('&amp;', '&').replaceAll('&lt;', '<').replaceAll('&gt;', '>');

    // 2. Docs (`/docs` & `/docs/:slug` for all 14 guides)
    for (const article of docsMod.DOC_ARTICLES) {
      const docRes = await renderRouteSsr(`/docs/${article.slug}`, { siteUrl: 'https://nulweld.dev' });
      const rawDocHtml = docRes.html;
      assert.equal(docRes.status, 200);
      assert.ok(docRes.head.includes(`rel="canonical" href="https://nulweld.dev/docs/${article.slug}"`));
      assert.ok(docRes.head.includes('TechArticle'), `Expected TechArticle JSON-LD on /docs/${article.slug}`);
      assert.doesNotMatch(rawDocHtml, /<a\b[^>]*>\s*<button\b/i, `/docs/${article.slug} must not nest <button> inside <a>`);
      assert.doesNotMatch(
        rawDocHtml,
        /<header\b[\s\S]*?<a\b[^>]*\bhref="\/docs"[^>]*>[\s\S]*?<\/header>/i,
        `L-15: /docs/${article.slug} header must not emit <a href="/docs">`,
      );
      assert.match(
        rawDocHtml,
        /<a\b[^>]*class="[^"]*\bnw-nav-link--active\b[^"]*"[^>]*href="\/docs\/getting-started"|<a\b[^>]*href="\/docs\/getting-started"[^>]*class="[^"]*\bnw-nav-link--active\b[^"]*"/i,
        `L-15: /docs/${article.slug} must highlight Docs nav link as active`,
      );
      const docHtml = decodeBasicEntities(rawDocHtml);
      assert.ok(docHtml.includes(article.title), `SSR failed for /docs/${article.slug}`);
      assert.ok(docHtml.includes('nw-reading-progress'), `Reading progress bar missing on /docs/${article.slug}`);
    }
    const gettingStartedHtml = (await renderRouteSsr('/docs/getting-started')).html;
    assert.ok(
      gettingStartedHtml.includes('<code class="nw-inline-code">npm run audit</code>'),
      'Docs callouts must render backticked inline code as <code class="nw-inline-code"> without raw backticks',
    );
    assert.equal(gettingStartedHtml.includes('`npm run audit`'), false);
    assert.ok(
      gettingStartedHtml.includes('nulweldComponents'),
      'Getting Started docs must showcase nulweldComponents() plugin',
    );
    assert.ok(
      gettingStartedHtml.includes('--preset backend'),
      'Getting Started docs must cover standalone --preset backend',
    );
    assert.equal(gettingStartedHtml.includes('nulweldUI'), false);

    const stripTags = (html) => decodeBasicEntities(html.replace(/<[^>]+>/g, ''));

    // Verify Workspace, Shared Libraries, Standalone Backend, and Full-Stack guides
    const workspaceDocText = stripTags((await renderRouteSsr('/docs/workspace-monorepo')).html);
    assert.ok(workspaceDocText.includes('nulweld.json'), 'workspace-monorepo doc must cover nulweld.json');
    assert.ok(workspaceDocText.includes('project.json'), 'workspace-monorepo doc must cover project.json');
    assert.ok(workspaceDocText.includes('.nulweld/cache'), 'workspace-monorepo doc must cover .nulweld/cache');
    assert.ok(workspaceDocText.includes('nulweld g lib'), 'workspace-monorepo doc must cover nulweld g lib');

    const sharedLibsDocText = stripTags((await renderRouteSsr('/docs/shared-libs-boundaries')).html);
    assert.ok(sharedLibsDocText.includes('@workspace/erp-shared'), 'shared-libs-boundaries doc must cover @workspace/* importPath');
    assert.ok(sharedLibsDocText.includes('boundary_runtime_mismatch'), 'shared-libs-boundaries doc must document boundary_runtime_mismatch');
    assert.ok(sharedLibsDocText.includes('boundary_deep_relative_import'), 'shared-libs-boundaries doc must document boundary_deep_relative_import');
    assert.ok(sharedLibsDocText.includes('Workspace & Shared Library Boundary Checker'), 'shared-libs-boundaries doc must embed WorkspaceBoundaryMiniDemo');

    const serverKernelText = stripTags((await renderRouteSsr('/docs/server-kernel')).html);
    assert.ok(serverKernelText.includes('--preset backend'), 'server-kernel doc must cover standalone --preset backend');
    assert.ok(serverKernelText.includes('nulweld server'), 'server-kernel doc must cover nulweld server');

    const fullstackDocText = stripTags((await renderRouteSsr('/docs/fullstack-ssr-architecture')).html);
    assert.ok(fullstackDocText.includes('apps/erp-web') || fullstackDocText.includes('erp-web/'), 'fullstack-ssr-architecture doc must cover ERP workspace anatomy');
    assert.ok(fullstackDocText.includes('WebAppModule.forRootAsync'), 'fullstack-ssr-architecture doc must cover single-port WebAppModule SSR');
    assert.ok(fullstackDocText.includes('?ticket='), 'fullstack-ssr-architecture doc must cover opaque realtime tickets');

    // Verify Backend Services, Providers & Scopes guide
    const backendSvcHtml = decodeBasicEntities((await renderRouteSsr('/docs/backend-services-di')).html);
    assert.ok(backendSvcHtml.includes('Scope.REQUEST'), 'Backend services doc must cover Scope.REQUEST');
    assert.ok(backendSvcHtml.includes('Scope.TRANSIENT'), 'Backend services doc must cover Scope.TRANSIENT');
    assert.ok(backendSvcHtml.includes('Scope.SINGLETON'), 'Backend services doc must cover Scope.SINGLETON');
    assert.ok(backendSvcHtml.includes('ModuleRef'), 'Backend services doc must cover ModuleRef.resolve()');
    assert.ok(backendSvcHtml.includes('RequestContext'), 'Backend services doc must cover RequestContext ALS');
    assert.ok(backendSvcHtml.includes('DI Scope Error'), 'Backend services doc must document scope-contagion guard');
    assert.ok(backendSvcHtml.includes('forwardRef'), 'Backend services doc must cover forwardRef()');
    const coreDocHtml = decodeBasicEntities((await renderRouteSsr('/docs/core-signals')).html);
    assert.ok(coreDocHtml.includes('ErrorBoundary'), 'core-signals doc must cover ErrorBoundary');
    assert.ok(coreDocHtml.includes('createId'), 'core-signals doc must cover createId');
    assert.ok(coreDocHtml.includes('inject('), 'core-signals doc must cover inject()');
    assert.ok(coreDocHtml.includes('Portal'), 'core-signals doc must cover Portal');
    assert.ok(coreDocHtml.includes('<Show'), 'core-signals doc must cover Show');
    assert.ok(coreDocHtml.includes('<For'), 'core-signals doc must cover For');

    // Verify Middleware, Custom Guards, Pipes & Exception Filters guide + embedded simulator
    const pipelineDocHtml = decodeBasicEntities((await renderRouteSsr('/docs/middleware-guards-pipeline')).html);
    assert.ok(pipelineDocHtml.includes('TenantHeaderGuard'), 'Pipeline doc must cover custom TenantHeaderGuard');
    assert.ok(pipelineDocHtml.includes('FeatureFlagGuard'), 'Pipeline doc must cover custom FeatureFlagGuard');
    assert.ok(pipelineDocHtml.includes('EnvelopeInterceptor'), 'Pipeline doc must cover async onion interceptors');
    assert.ok(pipelineDocHtml.includes('7-Stage Execution Trace'), 'Pipeline doc must embed live PipelineSimulatorLab');

    const diDocHtml = decodeBasicEntities((await renderRouteSsr('/docs/frontend-di-plugins')).html);
    assert.ok(diDocHtml.includes('CartStore'), 'frontend-di-plugins doc must cover @Injectable() stores');
    assert.ok(diDocHtml.includes('createContext'), 'frontend-di-plugins doc must cover createContext()');
    assert.ok(diDocHtml.includes('Scoped createContext() / getContext() Live'), 'frontend-di-plugins doc must embed FrontendDiMiniDemo');

    // 3. Components overview (`/components`) + ALL 38 detail routes (non-interactive overview cards, zero nested button-in-a)
    const rawOverviewHtml = (await renderRouteSsr('/components')).html;
    assert.doesNotMatch(rawOverviewHtml, /<a\b[^>]*>\s*<button\b/i, '/components overview must not nest <button> inside <a>');
    assert.ok(rawOverviewHtml.includes('nw-stretched-link'), '/components cards must stretch the card link over the whole card');
    assert.ok(rawOverviewHtml.includes('inert'), '/components preview stages must be non-interactive (inert)');
    const compsOverviewHtml = decodeBasicEntities(rawOverviewHtml);
    assert.ok(compsOverviewHtml.includes('Nulweld Components'));
    for (const comp of compsMod.COMPONENTS_CATALOG) {
      assert.ok(
        compsOverviewHtml.includes(comp.title),
        `Components overview missing component card: ${comp.title}`,
      );
      const detailDoc = await renderRouteSsr(`/components/${comp.slug}`);
      const detailHtml = decodeBasicEntities(detailDoc.html);
      assert.ok(detailHtml.includes(comp.title), `Detail SSR failed for /components/${comp.slug}`);
      assert.ok(detailHtml.includes('Props & Events API'), `Props API table missing on /components/${comp.slug}`);
      assert.ok(detailDoc.head.includes(comp.symbol), `Per-component <title> missing ${comp.symbol}`);
    }

    // 4. All extended & new Nc* component detail pages render their exact host tags in SSR
    const expectedHosts = [
      ['autocomplete', '<nc-autocomplete'],
      ['datepicker', '<nc-datepicker'],
      ['file-upload', '<nc-file-upload'],
      ['infinite-scroll', '<nc-infinite-scroll'],
      ['tree', '<nc-tree'],
      ['virtual-scroll', '<nc-virtual-scroll-viewport'],
      ['breadcrumb', '<nc-breadcrumb'],
      ['popover', '<nc-popover'],
      ['skeleton', '<nc-skeleton'],
      ['avatar', '<nc-avatar'],
      ['stepper', '<nc-stepper'],
      ['divider', '<nc-divider'],
      ['empty-state', '<nc-empty-state'],
    ];
    for (const [slug, hostTag] of expectedHosts) {
      const html = (await renderRouteSsr(`/components/${slug}`)).html;
      assert.ok(
        html.includes(hostTag),
        `/components/${slug} SSR output must include host element ${hostTag}`,
      );
    }
    for (const formSlug of ['input', 'select', 'autocomplete', 'datepicker', 'checkbox']) {
      const html = (await renderRouteSsr(`/components/${formSlug}`)).html;
      assert.doesNotMatch(
        html,
        /\bnc-(input|select|datepicker|checkbox)-primary\b/,
        `/components/${formSlug} SSR must not emit invalid nc-*-primary class`,
      );
    }
    const alertSsrHtml = (await renderRouteSsr('/components/alert')).html;
    assert.ok(alertSsrHtml.includes('nc-alert-subtle'), '/components/alert SSR must emit default subtle variant');
    assert.ok(alertSsrHtml.includes('nc-alert-info'), '/components/alert SSR must emit default info status');

    // 5. Playground (`/playground` across all 5 tabs) & real @nulweld/schema DTO validation
    for (const [tab, expectedText] of [
      ['signals', '<svg'],
      ['schema', 'DeploymentSpecDto'],
      ['pipeline', '7-Stage Execution Trace'],
      ['tokens', '--color-primary-default'],
      ['architecture', 'Workspace & Shared Library Boundary Checker'],
    ]) {
      const rawTabHtml = (await renderRouteSsr(`/playground?tab=${tab}`)).html;
      assert.doesNotMatch(rawTabHtml, /<a\b[^>]*>\s*<button\b/i, `/playground?tab=${tab} must not nest <button> inside <a>`);
      const tabHtml = decodeBasicEntities(rawTabHtml);
      assert.ok(tabHtml.includes('Interactive Playground'));
      assert.ok(tabHtml.includes(expectedText), `Playground tab "${tab}" missing expected content "${expectedText}"`);
    }
    const notFoundDoc = await renderRouteSsr('/does-not-exist');
    assert.equal(notFoundDoc.status, 404, 'Unknown route must report HTTP 404 status');
    assert.ok(notFoundDoc.head.includes('noindex, nofollow'), '404 route must emit noindex robots meta');
    assert.doesNotMatch(notFoundDoc.html, /<a\b[^>]*>\s*<button\b/i, '404 page must not nest <button> inside <a>');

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

test('demo/: Mock-DOM verifies EN/DE aria-pressed switcher (no HR), Dark-default/Light theme toggle, and Ctrl+K Quick Search modal', async () => {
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

        // 1. i18n EN/DE switcher with aria-pressed="true"/"false" (HR completely removed)
        const getLangBtns = () => {
          const rightBar = appRoot.querySelector('.nw-navbar-right');
          assert.ok(rightBar, 'Navbar right container must exist');
          return rightBar.querySelectorAll('.nw-lang-btn');
        };
        let langBtns = getLangBtns();
        assert.equal(langBtns.length, 2, 'Expected EN and DE language buttons only (no HR)');
        assert.equal(langBtns[0].getAttribute('aria-pressed'), 'true');
        assert.equal(langBtns[1].getAttribute('aria-pressed'), 'false');
        assert.equal(langBtns.some((b) => b.textContent.trim().toUpperCase() === 'HR'), false, 'HR locale must be removed');

        // Switch to German (DE)
        langBtns[1].dispatchEvent({ type: 'click' });
        langBtns = getLangBtns();
        assert.equal(langBtns[0].getAttribute('aria-pressed'), 'false');
        assert.equal(langBtns[1].getAttribute('aria-pressed'), 'true');
        assert.ok(appRoot.textContent.includes('Null Abhängigkeiten.'), 'UI should translate reactively to DE');

        // Switch back to English (EN)
        langBtns[0].dispatchEvent({ type: 'click' });
        assert.ok(appRoot.textContent.includes('Zero Dependencies.'));

        // 2. Navbar no longer renders the 0 deps chip
        assert.equal(
          appRoot.querySelector('.nw-header-badge-wrap'),
          null,
          'Navbar must not render the removed 0 deps chip wrapper',
        );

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
        assert.equal(showcaseTabs.length, 7, 'Home showcase must render all 7 tabs including Workspace & Libs');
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
        assert.ok(
          document.documentElement.classList.contains('nc-theme-dark'),
          'Initial theme must default to Dark (.nc-theme-dark)',
        );
        themeBtn.dispatchEvent({ type: 'click' });
        assert.ok(
          document.documentElement.classList.contains('nc-theme-default'),
          'Clicking theme toggle from Dark default must switch documentElement to .nc-theme-default',
        );
        showcaseState = getShowcaseState();
        assert.equal(showcaseState.activeText, 'Backend Controller', 'Toggling Light theme must NOT reset selected tab');
        assert.equal(showcaseState.backendSelected, 'true', 'Backend Controller must keep aria-selected="true" in Light theme');
        assert.equal(
          showcaseState.codeTitle,
          'server/releases.controller.ts',
          'Toggling Light theme must keep server/releases.controller.ts visible (not web/release-workbench.tsx)',
        );

        themeBtn.dispatchEvent({ type: 'click' });
        assert.ok(
          document.documentElement.classList.contains('nc-theme-dark'),
          'Clicking theme toggle again must restore .nc-theme-dark',
        );
        showcaseState = getShowcaseState();
        assert.equal(showcaseState.activeText, 'Backend Controller', 'Toggling back to Dark theme must preserve selected tab');
        assert.equal(showcaseState.backendSelected, 'true', 'Backend Controller must keep aria-selected="true" in Dark theme');
        assert.equal(
          showcaseState.codeTitle,
          'server/releases.controller.ts',
          'Toggling back to Dark theme must keep server/releases.controller.ts visible',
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
        const headerLinks = appRoot.querySelector('header')?.querySelectorAll('a') || [];
        assert.equal(
          headerLinks.some((a) => a.getAttribute('href') === '/docs'),
          false,
          'L-15: Desktop header must not emit 301 redirect href="/docs"',
        );
        const docsNavLink = appRoot.querySelectorAll('.nw-nav-link').find((a) => a.getAttribute('href') === '/docs/getting-started');
        assert.ok(docsNavLink, 'Docs nav link must point directly to /docs/getting-started');
        docsNavLink.dispatchEvent({ type: 'click', button: 0, preventDefault() {} });
        await new Promise((r) => setTimeout(r, 15));
        assert.ok(
          scrollCalls.length > scrollCountBefore,
          'Navigating to a new SPA route must call window.scrollTo({ top: 0, left: 0 })',
        );
        assert.deepEqual(scrollCalls[scrollCalls.length - 1], { top: 0, left: 0 });
        assert.ok(
          appRoot
            .querySelectorAll('.nw-nav-link')
            .find((a) => a.getAttribute('href') === '/docs/getting-started')
            ?.classList.contains('nw-nav-link--active'),
          'L-15: Docs nav link must have nw-nav-link--active on /docs/getting-started',
        );

        // Open mobile drawer on a /docs/* route and verify mobile Docs link has no /docs 301 href and is active
        const mobileMenuBtn = appRoot.querySelector('.nw-mobile-menu-btn');
        assert.ok(mobileMenuBtn, 'Mobile menu toggle button must exist');
        mobileMenuBtn.dispatchEvent({ type: 'click' });
        const mobileLinks = appRoot.querySelectorAll('.nw-mobile-link');
        assert.equal(
          mobileLinks.some((a) => a.getAttribute('href') === '/docs'),
          false,
          'L-15: Mobile drawer must not emit 301 redirect href="/docs"',
        );
        const mobileDocsLink = mobileLinks.find((a) => a.getAttribute('href') === '/docs/getting-started');
        assert.ok(mobileDocsLink, 'L-15: Mobile drawer Docs link must point to /docs/getting-started');
        assert.ok(
          mobileDocsLink.classList.contains('nw-mobile-link--active'),
          'L-15: Mobile drawer Docs link must be highlighted active on /docs/*',
        );
        mobileMenuBtn.dispatchEvent({ type: 'click' });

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

        // 5. NcFileUpload workbench: removing items while "Simulate error state" is ON never duplicates/persists f-err
        const mountReady = async (initialPath, targetEl) => {
          const a = appMod.createDemoApp({ mode: 'memory', initialPath, stylesHref: null });
          await a.inject(ROUTER_TOKEN).isReady();
          a.mount(targetEl);
          return a;
        };

        const fuRoot = document.createElement('div');
        document.body.appendChild(fuRoot);
        const fuApp = await mountReady('/components/file-upload', fuRoot);
        const fuToggles = fuRoot.querySelectorAll('nc-toggle');
        const errToggle = fuToggles[1];
        assert.ok(errToggle, 'Simulate error state toggle must exist');
        errToggle.dispatchEvent({ type: 'click' });
        assert.equal(fuRoot.querySelectorAll('.nc-file-upload-item').length, 3);
        // Remove first sample item while error state is ON -> should have 2 items (1 sample + 1 f-err), no duplicate f-err
        const fuItems1 = fuRoot.querySelectorAll('.nc-file-upload-item');
        fuItems1[0].querySelector('button').dispatchEvent({ type: 'click' });
        assert.equal(fuRoot.querySelectorAll('.nc-file-upload-item').length, 2);
        // Remove f-err itself -> should clear simulated error state cleanly, leaving 1 sample item
        const fuItems2 = fuRoot.querySelectorAll('.nc-file-upload-item');
        fuItems2[1].querySelector('button').dispatchEvent({ type: 'click' });
        assert.equal(fuRoot.querySelectorAll('.nc-file-upload-item').length, 1);
        assert.equal(fuRoot.textContent.includes('oversized-bundle.zip'), false);
        fuApp.unmount();

        // 6. NcAlert workbench: closing alert shows "Restore Alert" button and restores cleanly
        const alRoot = document.createElement('div');
        document.body.appendChild(alRoot);
        const alApp = await mountReady('/components/alert', alRoot);
        const closableToggle = alRoot.querySelector('nc-toggle');
        assert.ok(closableToggle, 'closable toggle must exist');
        closableToggle.dispatchEvent({ type: 'click' });
        const closeAlertBtn = alRoot.querySelector('nc-alert')?.querySelector('button');
        assert.ok(closeAlertBtn, 'Closable NcAlert must render close button');
        closeAlertBtn.dispatchEvent({ type: 'click' });
        const restoreBtn = alRoot.querySelectorAll('button').find((b) => b.textContent.includes('Restore Alert'));
        assert.ok(restoreBtn, 'Dismissed alert workbench must show Restore Alert button');
        restoreBtn.dispatchEvent({ type: 'click' });
        assert.ok(alRoot.querySelector('nc-alert'), 'Clicking Restore Alert must restore NcAlert');
        alApp.unmount();

        // 7. Playground client DOM mount: SignalsDagLab effect() must not infinite-loop and tab switching works cleanly
        const pgRoot = document.createElement('div');
        document.body.appendChild(pgRoot);
        const pgApp = await mountReady('/playground', pgRoot);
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
        const pipeToggles = pgRoot.querySelectorAll('nc-toggle');
        assert.ok(pipeToggles.length >= 2, 'Pipeline simulator must expose feature flag and envelope toggles');
        pipeToggles[0].dispatchEvent({ type: 'click' });
        assert.ok(pgRoot.textContent.includes('HTTP 403 Forbidden'), 'Disabling FeatureFlagGuard must trigger 403 Forbidden');
        pgApp.unmount();

        // 8. NcDrawer detail workbench opens native <dialog.nc-drawer-native> on click and closes cleanly
        const drRoot = document.createElement('div');
        document.body.appendChild(drRoot);
        const drApp = await mountReady('/components/drawer', drRoot);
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

test('demo/: M-6/M-7/M-8/L-4 regressions — inline bold+code rendering, clean Quick Search subtitles/keywords, accurate MCP table & copy', async () => {
  const mirrorDir = buildCompiledDemoMirror();
  const tmpLlmsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nulweld-llms-test-'));
  try {
    const appMod = await import(pathToFileURL(path.join(mirrorDir, 'app.mjs')).href);
    const docsMod = await import(pathToFileURL(path.join(mirrorDir, 'data/docs.mjs')).href);
    const docsPageMod = await import(pathToFileURL(path.join(mirrorDir, 'pages/docs.mjs')).href);
    const searchMod = await import(pathToFileURL(path.join(mirrorDir, 'components/search-modal.mjs')).href);

    // 1. M-6: Pure VNode inline markdown renders **bold**, `code`, and nested **bold `code`** cleanly without leaking ** or splitting globs inside backticks
    assert.equal(typeof docsPageMod.renderInlineMarkdown, 'function');
    assert.equal(typeof docsPageMod.renderInlineCode, 'function');

    const renderInlineHtml = (text) => renderToString(h('p', null, docsPageMod.renderInlineMarkdown(text)));
    assert.equal(
      renderInlineHtml('Use **all major coding agents** with `nulweld mcp`.'),
      '<p>Use <strong>all major coding agents</strong> with <code class="nw-inline-code">nulweld mcp</code>.</p>',
    );
    assert.equal(
      renderInlineHtml('Serializes as **RFC 9457 `application/problem+json`** with `requestId`.'),
      '<p>Serializes as <strong>RFC 9457 <code class="nw-inline-code">application/problem+json</code></strong> with <code class="nw-inline-code">requestId</code>.</p>',
    );
    assert.equal(
      renderInlineHtml('Glob `apps/**/*` and **bold `apps/**/*` glob** stay verbatim.'),
      '<p>Glob <code class="nw-inline-code">apps/**/*</code> and <strong>bold <code class="nw-inline-code">apps/**/*</code> glob</strong> stay verbatim.</p>',
    );
    assert.equal(
      renderInlineHtml('Plain glob apps/**/* stays untouched and html`` stays intact.'),
      '<p>Plain glob apps/**/* stays untouched and html`` stays intact.</p>',
    );

    // SSR /docs/ai-mcp-workflows and /docs/middleware-guards-pipeline emit <strong> with zero raw ** in doc paragraphs
    const aiDocHtml = (
      await appMod
        .createDemoApp({ mode: 'memory', initialPath: '/docs/ai-mcp-workflows', stylesHref: null })
        .renderDocument()
    ).html;
    assert.ok(
      aiDocHtml.includes('<strong>all major coding agents</strong>'),
      '/docs/ai-mcp-workflows must render <strong>all major coding agents</strong>',
    );
    assert.ok(
      aiDocHtml.includes('<code class="nw-inline-code">CLAUDE.md</code> + <code class="nw-inline-code">.mcp.json</code> (Claude Code)'),
      '/docs/ai-mcp-workflows must list CLAUDE.md + .mcp.json for Claude Code',
    );
    assert.equal(aiDocHtml.includes('**all major coding agents**'), false);

    const pipelineDocHtml = (
      await appMod
        .createDemoApp({ mode: 'memory', initialPath: '/docs/middleware-guards-pipeline', stylesHref: null })
        .renderDocument()
    ).html;
    assert.ok(
      pipelineDocHtml.includes('<strong>RFC 9457 <code class="nw-inline-code">application/problem+json</code></strong>'),
      '/docs/middleware-guards-pipeline must render nested code inside strong cleanly',
    );
    assert.equal(pipelineDocHtml.includes('**RFC 9457'), false);

    // Every doc article paragraph across all 13 guides must leak zero literal ** markdown markers
    for (const article of docsMod.DOC_ARTICLES) {
      const html = (
        await appMod
          .createDemoApp({ mode: 'memory', initialPath: `/docs/${article.slug}`, stylesHref: null })
          .renderDocument()
      ).html;
      const paragraphs = [...html.matchAll(/<p class="nw-doc-p">([\s\S]*?)<\/p>/g)].map((m) => m[1]);
      assert.ok(paragraphs.length > 0, `Expected rendered doc paragraphs on /docs/${article.slug}`);
      for (const pHtml of paragraphs) {
        assert.equal(
          pHtml.includes('**'),
          false,
          `Rendered paragraph on /docs/${article.slug} leaked literal "**": ${pHtml}`,
        );
      }
    }

    // 2. M-6 & L-4: Quick Search strips inline markdown from subtitles and indexes agent names in paragraph text
    assert.equal(typeof searchMod.stripInlineMarkdown, 'function');
    assert.equal(
      searchMod.stripInlineMarkdown('**RFC 9457 `application/problem+json`** and `apps/**/*` and apps/**/*'),
      'RFC 9457 application/problem+json and apps/**/* and apps/**/*',
    );
    assert.equal(searchMod.stripInlineMarkdown('Use html`` templates'), 'Use html`` templates');

    for (const entry of searchMod.SEARCH_INDEX) {
      if (entry.group !== 'Docs') continue;
      assert.equal(
        entry.subtitle.includes('**'),
        false,
        `Quick Search subtitle for ${entry.id} leaked "**": ${entry.subtitle}`,
      );
      assert.doesNotMatch(
        entry.subtitle,
        /`[^`]+`/,
        `Quick Search subtitle for ${entry.id} leaked backtick code span: ${entry.subtitle}`,
      );
    }

    const aiKitEntry = searchMod.SEARCH_INDEX.find((e) => e.id === 'doc-ai-mcp-workflows-ai-kit-llms');
    assert.ok(aiKitEntry, 'Expected ai-kit-llms Quick Search entry');
    assert.ok(aiKitEntry.subtitle.includes('all major coding agents'));
    assert.equal(aiKitEntry.subtitle.includes('`'), false);
    assert.equal(aiKitEntry.subtitle.includes('**'), false);

    for (const agentQuery of ['claude', 'cursor', 'copilot', 'codex']) {
      const matches = searchMod.filterSearchEntries(agentQuery);
      assert.ok(
        matches.some((m) => m.to === '/docs/ai-mcp-workflows#ai-kit-llms'),
        `Quick Search query "${agentQuery}" must return /docs/ai-mcp-workflows#ai-kit-llms`,
      );
    }

    // 3. M-7 & M-8: MCP Tools API table matches packages/cli/lib/mcp.mjs schemas and ai init vs ai sync
    const aiArticle = docsMod.findDocBySlug('ai-mcp-workflows');
    assert.ok(aiArticle);
    const mcpSection = aiArticle.sections.find((s) => s.id === 'mcp-server');
    assert.ok(mcpSection && Array.isArray(mcpSection.apiTable));
    const byApi = new Map(mcpSection.apiTable.map((row) => [row.api, row]));

    const docsTool = byApi.get('nulweld_docs');
    assert.ok(docsTool);
    assert.match(docsTool.signature, /\btopic\?/);
    assert.match(docsTool.signature, /\bincludeTypes\?/);
    assert.match(docsTool.signature, /\bquery\?/);
    assert.doesNotMatch(docsTool.signature, /\bpackage\b/);

    const genTool = byApi.get('nulweld_generate');
    assert.ok(genTool);
    assert.match(genTool.signature, /\bgenerator\b/);
    assert.match(genTool.signature, /\bname\b/);
    assert.match(genTool.signature, /\bapply\?/);
    assert.match(genTool.notes, /--allow-write/);

    const graphTool = byApi.get('nulweld_workspace_graph');
    assert.ok(graphTool);
    assert.match(graphTool.signature, /\baffected\?/);
    assert.match(graphTool.signature, /\bbase\?/);
    assert.match(graphTool.signature, /\bhead\?/);

    const auditTool = byApi.get('nulweld_audit');
    assert.ok(auditTool);
    assert.match(auditTool.signature, /\bproject\?/);
    assert.match(auditTool.signature, /\bdir\?/);

    const introspectTool = byApi.get('nulweld_live_introspect');
    assert.ok(introspectTool);
    assert.match(introspectTool.signature, /\burl\?/);
    assert.match(introspectTool.signature, /\bpath\?/);
    assert.match(introspectTool.signature, /\bsection\?/);
    assert.match(introspectTool.signature, /\bbearerToken\?/);

    const aiKitSection = aiArticle.sections.find((s) => s.id === 'ai-kit-llms');
    assert.ok(aiKitSection?.code?.source);
    assert.match(aiKitSection.code.source, /npx nulweld ai init/);
    assert.match(aiKitSection.code.source, /npx nulweld ai sync/);

    // 4. L-4 & M-8: Updated demo copy (38 Nulweld Components) and generate-llms-txt.mjs commands
    const indexHtml = fs.readFileSync(path.join(DEMO_DIR, 'index.html'), 'utf8');
    assert.ok(indexHtml.includes('38 Nulweld Components (Nc*)'));
    assert.equal(indexHtml.includes('30 Fluent UI components'), false);

    const accordionHtml = (
      await appMod
        .createDemoApp({ mode: 'memory', initialPath: '/components/accordion', stylesHref: null })
        .renderDocument()
    ).html;
    assert.ok(accordionHtml.includes('all 38 components'));
    assert.equal(accordionHtml.includes('all 30 components'), false);

    const { llmsPath } = generateLlmsTxt({ outDir: tmpLlmsDir, silent: true });
    const generatedLlms = fs.readFileSync(llmsPath, 'utf8');
    assert.ok(generatedLlms.includes('--agents all|universal,claude,cursor,copilot'));
    assert.ok(generatedLlms.includes('nulweld ai init [--agents claude,cursor]'));
    assert.ok(generatedLlms.includes('nulweld ai sync'));
  } finally {
    fs.rmSync(mirrorDir, { recursive: true, force: true });
    fs.rmSync(tmpLlmsDir, { recursive: true, force: true });
  }
});

test('demo/: M-17/M-21/L-9/L-10/L-11/L-12/L-13 regressions — checkbox indeterminate, upload IDs, progressBar showValue, New Additions count, mobile select a11y, catalog defaults, and llms sync', async () => {
  const mirrorDir = buildCompiledDemoMirror();
  const tmpLlmsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nulweld-llms-parity-'));
  try {
    const appMod = await import(pathToFileURL(path.join(mirrorDir, 'app.mjs')).href);
    const compsMod = await import(pathToFileURL(path.join(mirrorDir, 'data/components-catalog.mjs')).href);

    // M-17: Zero stale "30 Resolve Rc* + 8 ..." / "30 Rc* + 8 Nc*" copy in GETTING_STARTED.md and llms*.txt, plus exact sync parity
    const gettingStartedMd = fs.readFileSync(path.join(ROOT_DIR, 'docs', 'GETTING_STARTED.md'), 'utf8');
    assert.ok(
      gettingStartedMd.includes('38 Nulweld Components (`Nc*`, `@nulweld/components` + `@nulweld/styles`)'),
      'docs/GETTING_STARTED.md must document 38 Nulweld Components (Nc*)',
    );
    assert.doesNotMatch(gettingStartedMd, /30\s+(?:Resolve\s+)?`?Rc\*/);

    const { llmsPath, llmsFullPath } = generateLlmsTxt({ outDir: tmpLlmsDir, silent: true });
    const freshLlms = fs.readFileSync(llmsPath, 'utf8');
    const freshLlmsFull = fs.readFileSync(llmsFullPath, 'utf8');
    const committedLlms = fs.readFileSync(path.join(DEMO_DIR, 'llms.txt'), 'utf8');
    const committedLlmsFull = fs.readFileSync(path.join(DEMO_DIR, 'llms-full.txt'), 'utf8');

    assert.doesNotMatch(freshLlms, /30\s+(?:Resolve\s+)?`?Rc\*/);
    assert.ok(freshLlms.includes('38 Nulweld Components (Nc*)'));
    assert.ok(freshLlms.includes('[Nulweld Components (Nc*) & Fluent Tokens](/docs/ui-design-system)'));
    assert.equal(committedLlms, freshLlms, 'apps/demo/llms.txt must match npm run sync:llms output');
    assert.equal(committedLlmsFull, freshLlmsFull, 'apps/demo/llms-full.txt must match npm run sync:llms output');

    // L-11: Overview /components renders dynamic New Additions (14) matching actual isNew count
    const newCount = compsMod.COMPONENTS_CATALOG.filter((c) => c.isNew).length;
    assert.equal(newCount, 14);
    const overviewHtml = (
      await appMod
        .createDemoApp({ mode: 'memory', initialPath: '/components', stylesHref: null })
        .renderDocument()
    ).html;
    assert.ok(
      overviewHtml.includes(`New Additions (${newCount})`),
      `Overview /components must render "New Additions (${newCount})"`,
    );
    assert.equal(overviewHtml.includes('New Additions (8)'), false, 'Stale "New Additions (8)" must not appear');

    // L-12: Mobile NcSelect uses aria-labelledby instead of invalid <label for="..."> on custom element
    const docMobileHtml = (
      await appMod
        .createDemoApp({ mode: 'memory', initialPath: '/docs/getting-started', stylesHref: null })
        .renderDocument()
    ).html;
    assert.ok(docMobileHtml.includes('id="nw-mobile-doc-select-label"'));
    assert.ok(docMobileHtml.includes('aria-labelledby="nw-mobile-doc-select-label"'));
    assert.equal(docMobileHtml.includes('for="nw-mobile-doc-select"'), false);

    const compMobileHtml = (
      await appMod
        .createDemoApp({ mode: 'memory', initialPath: '/components/button', stylesHref: null })
        .renderDocument()
    ).html;
    assert.ok(compMobileHtml.includes('id="nw-mobile-comp-select-label"'));
    assert.ok(compMobileHtml.includes('aria-labelledby="nw-mobile-comp-select-label"'));
    assert.equal(compMobileHtml.includes('for="nw-mobile-comp-select"'), false);

    // L-10 & L-13: Catalog Props API defaultVal parity
    const findProp = (slug, propName) => {
      const comp = compsMod.getComponentBySlug(slug);
      assert.ok(comp, `Missing catalog entry for ${slug}`);
      const row = comp.propsApi.find((p) => p.prop === propName);
      assert.ok(row, `Missing prop "${propName}" in catalog entry "${slug}"`);
      return row.defaultVal;
    };
    assert.equal(findProp('slider', 'status'), "'default'");
    assert.equal(findProp('card', 'bordered / shadow / padding'), 'true / false / true');
    assert.equal(findProp('table', 'emptyText'), "'No records found'");
    assert.equal(findProp('paginator', 'pageSizeOptions'), '[]');
    assert.equal(findProp('progress-bar', 'showValue'), 'true');

    // Interactive DOM regressions: M-21 (Checkbox indeterminate), L-9 (FileUpload unique IDs), L-10 (ProgressBar showValue={false})
    await withMockDOM(async ({ document }) => {
      const prevWin = globalThis.window;
      globalThis.window = /** @type {any} */ ({
        location: { pathname: '/', search: '', hash: '', href: 'http://localhost:3000/' },
        history: { pushState() {}, replaceState() {} },
        scrollTo() {},
        addEventListener() {},
        removeEventListener() {},
      });
      try {
        // M-21: Toggling indeterminate ON in checkbox workbench clears checked and emits valid TSX
        const cbRoot = document.createElement('div');
        document.body.appendChild(cbRoot);
        const cbApp = appMod.createDemoApp({ mode: 'memory', initialPath: '/components/checkbox', stylesHref: null });
        await cbApp.inject(ROUTER_TOKEN).isReady();
        cbApp.mount(cbRoot);
        const indetToggle = cbRoot.querySelectorAll('nc-toggle')[0];
        assert.ok(indetToggle, 'Checkbox workbench must render indeterminate toggle');
        indetToggle.dispatchEvent({ type: 'click' });
        const cbEl = cbRoot.querySelector('nc-checkbox');
        assert.ok(cbEl, 'Checkbox preview must exist');
        assert.ok(
          cbEl.querySelector('.nc-checkbox-indeterminate'),
          'Toggling indeterminate ON must render .nc-checkbox-indeterminate',
        );
        assert.equal(
          cbEl.querySelector('.nc-checkbox-checked'),
          null,
          'Toggling indeterminate ON must clear .nc-checkbox-checked',
        );
        const cbCode = cbRoot.querySelector('.nw-code-pre')?.textContent || '';
        assert.ok(cbCode.includes('checked={false}'), `Generated checkbox TSX must emit checked={false}, got:\n${cbCode}`);
        assert.ok(cbCode.includes('indeterminate'), `Generated checkbox TSX must emit indeterminate, got:\n${cbCode}`);
        cbApp.unmount();

        // L-9: FileUpload simulated file IDs never collide after removing a file then adding another
        const fuRoot = document.createElement('div');
        document.body.appendChild(fuRoot);
        const fuApp = appMod.createDemoApp({ mode: 'memory', initialPath: '/components/file-upload', stylesHref: null });
        await fuApp.inject(ROUTER_TOKEN).isReady();
        fuApp.mount(fuRoot);
        const findAddBtn = () =>
          fuRoot.querySelectorAll('button').find((b) => b.textContent.includes('+ Add Simulated File'));
        assert.ok(findAddBtn(), 'Add Simulated File button must exist');
        findAddBtn().dispatchEvent({ type: 'click' }); // adds sim-3 (3 items total)
        assert.equal(fuRoot.querySelectorAll('.nc-file-upload-item').length, 3);
        // Remove the first sample item -> 2 items remain (f2, sim-3)
        fuRoot.querySelectorAll('.nc-file-upload-item')[0].querySelector('button').dispatchEvent({ type: 'click' });
        assert.equal(fuRoot.querySelectorAll('.nc-file-upload-item').length, 2);
        // Add another simulated file -> must NOT collide with sim-3 (3 items total)
        findAddBtn().dispatchEvent({ type: 'click' });
        const itemsAfter = fuRoot.querySelectorAll('.nc-file-upload-item');
        assert.equal(itemsAfter.length, 3);
        const fileNames = itemsAfter.map((el) => el.querySelector('.nc-file-upload-item-name')?.textContent || el.textContent);
        assert.equal(
          new Set(fileNames).size,
          fileNames.length,
          `Simulated file entries must remain unique after delete+add, got: ${JSON.stringify(fileNames)}`,
        );
        // Removing the first simulated file must delete exactly 1 item (not 2 due to duplicate ID)
        itemsAfter[1].querySelector('button').dispatchEvent({ type: 'click' });
        assert.equal(fuRoot.querySelectorAll('.nc-file-upload-item').length, 2);
        fuApp.unmount();

        // L-10: ProgressBar workbench emits showValue={false} when toggled OFF (and omits redundant showValue when ON)
        const pbRoot = document.createElement('div');
        document.body.appendChild(pbRoot);
        const pbApp = appMod.createDemoApp({ mode: 'memory', initialPath: '/components/progress-bar', stylesHref: null });
        await pbApp.inject(ROUTER_TOKEN).isReady();
        pbApp.mount(pbRoot);
        const initialPbCode = pbRoot.querySelector('.nw-code-pre')?.textContent || '';
        assert.equal(
          initialPbCode.includes('showValue={false}'),
          false,
          'Initial ProgressBar TSX should not emit showValue={false} when showValue is ON',
        );
        const showValToggle = pbRoot.querySelectorAll('nc-toggle')[0];
        assert.ok(showValToggle, 'ProgressBar workbench must render showValue toggle');
        showValToggle.dispatchEvent({ type: 'click' });
        const offPbCode = pbRoot.querySelector('.nw-code-pre')?.textContent || '';
        assert.ok(
          offPbCode.includes('showValue={false}'),
          `Toggling showValue OFF must emit showValue={false}, got:\n${offPbCode}`,
        );
        pbApp.unmount();
      } finally {
        if (prevWin === undefined) delete globalThis.window;
        else globalThis.window = prevWin;
      }
    });
  } finally {
    fs.rmSync(mirrorDir, { recursive: true, force: true });
    fs.rmSync(tmpLlmsDir, { recursive: true, force: true });
  }
});

test('demo/: mobile grid containment, SearchModal Enter close (no focus bounce), and Reveal scroll fail-safe', async () => {
  const scssPath = path.join(DEMO_DIR, 'styles.scss');
  const compiledCss = compileScss(fs.readFileSync(scssPath, 'utf8'), scssPath, {
    rootDir: DEMO_DIR,
  }).css;
  assert.doesNotMatch(
    compiledCss,
    /grid-template-columns\s*:\s*1fr\s*;/,
    'Compiled styles.scss must use minmax(0, 1fr) instead of bare 1fr so wide <pre> blocks never blow out mobile grids',
  );
  assert.match(compiledCss, /\.nw-hero-copy\s*\{[^}]*min-width:\s*0/);
  assert.match(compiledCss, /\.nw-hero-preview\s*\{[^}]*min-width:\s*0/);
  assert.match(compiledCss, /\.nw-code\s*\{[^}]*min-width:\s*0/);

  const mirrorDir = buildCompiledDemoMirror();
  try {
    const appMod = await import(pathToFileURL(path.join(mirrorDir, 'app.mjs')).href);

    await withMockDOM(async ({ document }) => {
      const prevWin = globalThis.window;
      const prevIO = globalThis.IntersectionObserver;
      /** @type {Map<string, Set<Function>>} */
      const listeners = new Map();
      let revealedTop = 2000;

      globalThis.window = /** @type {any} */ ({
        innerHeight: 900,
        scrollY: 0,
        location: { pathname: '/', search: '', hash: '', href: 'http://localhost:3000/' },
        history: { pushState() {}, replaceState() {} },
        scrollTo() {},
        matchMedia: () => ({ matches: false }),
        addEventListener(type, fn) {
          if (!listeners.has(type)) listeners.set(type, new Set());
          listeners.get(type).add(fn);
        },
        removeEventListener(type, fn) {
          listeners.get(type)?.delete(fn);
        },
      });
      globalThis.IntersectionObserver = /** @type {any} */ (
        class MockIO {
          observe() {}
          disconnect() {}
        }
      );

      const origCreate = document.createElement.bind(document);
      document.createElement = (tag) => {
        const el = origCreate(tag);
        el.getBoundingClientRect = () => {
          const cls = el.getAttribute('class') || '';
          if (cls.includes('nw-reveal')) {
            return { top: revealedTop, left: 0, width: 1000, height: 400 };
          }
          return { top: 0, left: 0, width: 1000, height: 400 };
        };
        return el;
      };

      try {
        const root = document.createElement('div');
        document.body.appendChild(root);
        const app = appMod.createDemoApp({ mode: 'memory', initialPath: '/', theme: 'dark', locale: 'en', stylesHref: null });
        const router = app.inject(ROUTER_TOKEN);
        await router.isReady();
        app.mount(root);

        // 1. Reveal starts pending below the fold and transitions to visible on window scroll even if IO never fires
        const reveals = root.querySelectorAll('.nw-reveal');
        assert.ok(reveals.length >= 6, 'HomePage must render all 6 Reveal sections');
        assert.ok(
          reveals.every((el) => (el.getAttribute('class') || '').includes('nw-reveal--pending')),
          'Below-the-fold Reveal blocks should initialize in pending state',
        );
        revealedTop = -200; // Simulates jumping directly to footer past all sections
        for (const fn of listeners.get('scroll') || []) fn();
        assert.ok(
          reveals.every((el) => (el.getAttribute('class') || '').includes('nw-reveal--visible')),
          'Jumping past Reveal sections must mark every section visible via scroll fail-safe',
        );

        // 2. SearchModal: Enter on 'datepicker' closes modal cleanly without bouncing focus to trigger button
        const trigger = root.querySelector('.nw-search-trigger');
        assert.ok(trigger, 'Search trigger button must exist');
        let triggerFocusCount = 0;
        trigger.focus = () => {
          triggerFocusCount++;
        };
        document.activeElement = trigger;
        trigger.dispatchEvent({ type: 'click' });
        assert.ok(root.querySelector('.nw-search-modal'), 'Clicking trigger must open SearchModal');

        const input = root.querySelector('input.nw-search-input');
        assert.ok(input, 'SearchModal input must exist');
        input.value = 'datepicker';
        input.dispatchEvent({ type: 'input', target: input });
        const marks = root.querySelectorAll('mark.nw-search-mark');
        assert.ok(marks.length >= 1, 'Typing datepicker must render highlighted <mark class="nw-search-mark">');

        let prevented = false;
        let stopped = false;
        input.dispatchEvent({
          type: 'keydown',
          key: 'Enter',
          preventDefault() {
            prevented = true;
          },
          stopPropagation() {
            stopped = true;
          },
        });
        assert.equal(prevented, true);
        assert.equal(stopped, true);
        assert.equal(root.querySelector('.nw-search-modal'), null, 'Pressing Enter must close SearchModal immediately');
        await new Promise((r) => setTimeout(r, 40));
        assert.equal(triggerFocusCount, 0, 'Navigating via Enter must NOT restore focus back to .nw-search-trigger');
        assert.equal(router.current.peek().path, '/components/datepicker');
        assert.equal(root.querySelector('.nw-search-modal'), null, 'SearchModal must remain closed after route transition');

        app.unmount();

        // 3. Docs right TOC: zero font-weight shift on active class & smooth-scroll lock prevents jumping
        const tocActiveRuleMatch = compiledCss.match(/\.nw-toc-link--active\s*\{[^}]*\}/);
        assert.ok(tocActiveRuleMatch, 'Compiled styles must include .nw-toc-link--active rule');
        assert.doesNotMatch(
          tocActiveRuleMatch[0],
          /font-weight\s*:/i,
          '.nw-toc-link--active must not change font-weight (prevents vertical wrapping jumps in right TOC)',
        );

        const docsRoot = document.createElement('div');
        document.body.appendChild(docsRoot);
        const docsApp = appMod.createDemoApp({
          mode: 'memory',
          initialPath: '/docs/backend-services-di',
          theme: 'dark',
          locale: 'en',
          stylesHref: null,
        });
        await docsApp.inject(ROUTER_TOKEN).isReady();
        docsApp.mount(docsRoot);

        const tocLinks = docsRoot.querySelectorAll('.nw-toc-link');
        assert.equal(tocLinks.length, 5, 'backend-services-di guide must render 5 right TOC links');
        assert.ok(
          (tocLinks[0].getAttribute('class') || '').includes('nw-toc-link--active'),
          'First TOC section should start active',
        );

        // Attach mock section bounding boxes simulating page still at top while smooth scrolling down
        const sectionTops = new Map([
          ['authoring-services', 80],
          ['provider-scopes', 640],
          ['request-context-als', 1300],
          ['custom-providers', 1950],
          ['module-ref-cycles-testing', 2600],
        ]);
        for (const [secId] of sectionTops) {
          const secEl = docsRoot.querySelector(`#${secId}`);
          assert.ok(secEl, `Expected section #${secId} in rendered DocsPage`);
          secEl.getBoundingClientRect = () => ({ top: sectionTops.get(secId) ?? 0, left: 0, width: 720, height: 500 });
          secEl.scrollIntoView = () => {};
        }

        // Click 3rd TOC link -> active moves immediately to 3rd link and MUST NOT jump back during intermediate scroll events
        tocLinks[2].dispatchEvent({ type: 'click', preventDefault() {} });
        const getActiveHref = () =>
          docsRoot.querySelector('.nw-toc-link--active')?.getAttribute('href') || '';
        assert.equal(getActiveHref(), '#request-context-als');

        // Simulate intermediate smooth-scroll ticks passing section 1 & 2
        sectionTops.set('authoring-services', -120);
        sectionTops.set('provider-scopes', 90);
        for (const fn of listeners.get('scroll') || []) fn();
        assert.equal(
          getActiveHref(),
          '#request-context-als',
          'Intermediate scroll ticks during smooth scroll must NOT bounce active TOC link back up',
        );

        // Simulate smooth scroll settling via scrollend -> stays on clicked section without snapping back
        for (const fn of listeners.get('scrollend') || []) fn();
        assert.equal(
          getActiveHref(),
          '#request-context-als',
          'Settling on scrollend must keep clicked TOC section active',
        );

        // Subsequent manual scroll past section 4 updates TOC cleanly
        sectionTops.set('provider-scopes', -900);
        sectionTops.set('request-context-als', -300);
        sectionTops.set('custom-providers', 96);
        for (const fn of listeners.get('scroll') || []) fn();
        assert.equal(
          getActiveHref(),
          '#custom-providers',
          'Manual scrolling after smooth scroll settles must track current section accurately',
        );

        // Quick Search indexes Workspace, Shared Libs, Backend, and Request Scope guides cleanly
        const searchMod = await import(pathToFileURL(path.join(mirrorDir, 'components/search-modal.mjs')).href);
        const reqScopeMatches = searchMod.filterSearchEntries('request scope');
        assert.ok(
          reqScopeMatches.some((m) => m.to.startsWith('/docs/backend-services-di')),
          'Quick Search query "request scope" must find backend-services-di guide',
        );
        const wsMatches = searchMod.filterSearchEntries('shared lib');
        assert.ok(
          wsMatches.some((m) => m.to.startsWith('/docs/shared-libs-boundaries')),
          'Quick Search query "shared lib" must find shared-libs-boundaries guide',
        );
        const monorepoMatches = searchMod.filterSearchEntries('monorepo');
        assert.ok(
          monorepoMatches.some((m) => m.to.startsWith('/docs/workspace-monorepo')),
          'Quick Search query "monorepo" must find workspace-monorepo guide',
        );
        const backendMatches = searchMod.filterSearchEntries('preset backend');
        assert.ok(
          backendMatches.some((m) => m.to.startsWith('/docs/server-kernel')),
          'Quick Search query "preset backend" must find server-kernel guide',
        );

        docsApp.unmount();

        // Interactive WorkspaceBoundaryMiniDemo verification on /docs/shared-libs-boundaries
        const wbRoot = document.createElement('div');
        document.body.appendChild(wbRoot);
        const wbApp = appMod.createDemoApp({
          mode: 'memory',
          initialPath: '/docs/shared-libs-boundaries',
          theme: 'dark',
          locale: 'en',
          stylesHref: null,
        });
        await wbApp.inject(ROUTER_TOKEN).isReady();
        wbApp.mount(wbRoot);
        assert.ok(wbRoot.textContent.includes('Boundary Passed'), 'Default erp-web -> @workspace/erp-shared must PASS');
        // Select @workspace/billing-node from erp-web -> must trigger boundary_runtime_mismatch
        const wbSelects = wbRoot.querySelectorAll('nc-select');
        const impSelect = wbSelects[wbSelects.length - 1];
        assert.ok(impSelect, 'WorkspaceBoundaryMiniDemo import selector must exist');
        impSelect.dispatchEvent({ type: 'click', stopPropagation() {} });
        const billingOpt = wbRoot
          .querySelectorAll('.nc-select-option')
          .find((o) => o.textContent.includes('@workspace/billing-node'));
        assert.ok(billingOpt, 'Import selector must include @workspace/billing-node option');
        billingOpt.dispatchEvent({ type: 'click', stopPropagation() {} });
        assert.ok(
          wbRoot.textContent.includes('boundary_runtime_mismatch'),
          'Selecting @workspace/billing-node from erp-web must display boundary_runtime_mismatch violation',
        );
        wbApp.unmount();
      } finally {
        if (prevWin === undefined) delete globalThis.window;
        else globalThis.window = prevWin;
        if (prevIO === undefined) delete globalThis.IntersectionObserver;
        else globalThis.IntersectionObserver = prevIO;
      }
    });
  } finally {
    fs.rmSync(mirrorDir, { recursive: true, force: true });
  }
});

test('demo/: H-10/M-22/M-23/M-24/M-26/L-15 regressions — cookie-only SSR locale, real 404 on trailing/double-slash/url-only routes, no 404 canonical/og:url, SpotlightCard rAF & fallback, deterministic i18n formatting, and SSR-gated sitemap link', async () => {
  const mirrorDir = buildCompiledDemoMirror();
  try {
    const appMod = await import(pathToFileURL(path.join(mirrorDir, 'app.mjs')).href);
    const ssrMod = await import(pathToFileURL(path.join(mirrorDir, 'ssr.mjs')).href);
    const motionMod = await import(pathToFileURL(path.join(mirrorDir, 'components/motion.mjs')).href);

    // 1. H-10 (demo half): SSR locale strictly follows nw-locale cookie (never Accept-Language) to stay aligned with Vary: Cookie cache
    const acceptLangOnlyDoc = await ssrMod.render(
      {
        pathname: '/',
        cookies: {},
        getHeader: (name) => (String(name).toLowerCase() === 'accept-language' ? 'de-DE,de;q=0.9' : null),
      },
      { siteUrl: 'https://nulweld.dev' },
    );
    assert.equal(acceptLangOnlyDoc.status, 200);
    assert.equal(acceptLangOnlyDoc.htmlAttrs.lang, 'en', 'Accept-Language without nw-locale cookie must render en');
    assert.equal(acceptLangOnlyDoc.state.locale, 'en', 'ssrState.locale must stay en when nw-locale cookie is absent');
    assert.ok(acceptLangOnlyDoc.html.includes('Zero Dependencies.'));
    assert.equal(acceptLangOnlyDoc.html.includes('Null Abhängigkeiten.'), false);

    const cookieDeDoc = await ssrMod.render(
      {
        pathname: '/',
        cookies: { 'nw-locale': 'de' },
        getHeader: () => null,
      },
      { siteUrl: 'https://nulweld.dev' },
    );
    assert.equal(cookieDeDoc.status, 200);
    assert.equal(cookieDeDoc.htmlAttrs.lang, 'de', 'Cookie nw-locale=de must render de');
    assert.equal(cookieDeDoc.state.locale, 'de');
    assert.ok(cookieDeDoc.html.includes('Null Abhängigkeiten.'));

    // 2. M-22 & M-23: trailing-slash, double-slash, and ctx.url-only unknown routes return real 404 and omit canonical / og:url
    const unknownCases = [
      { label: 'unmatched path', ctx: { pathname: '/does-not-exist' } },
      { label: 'trailing-slash unknown doc', ctx: { pathname: '/docs/nonexistent/' } },
      { label: 'trailing-slash unknown component', ctx: { pathname: '/components/nonexistent/' } },
      { label: 'double-slash unknown doc', ctx: { pathname: '//docs/nonexistent' } },
      { label: 'ctx.url-only unknown doc', ctx: { url: new URL('https://nulweld.dev/docs/nonexistent') } },
      { label: 'ctx.url-only trailing-slash unknown component', ctx: { url: new URL('https://nulweld.dev/components/nonexistent/') } },
    ];
    for (const { label, ctx } of unknownCases) {
      const res = await ssrMod.render(ctx, { siteUrl: 'https://nulweld.dev' });
      assert.equal(res.status, 404, `${label} must return HTTP 404`);
      assert.ok(res.head.includes('noindex, nofollow'), `${label} must emit robots noindex, nofollow`);
      assert.equal(res.head.includes('rel="canonical"'), false, `${label} must NOT emit rel="canonical"`);
      assert.equal(res.head.includes('property="og:url"'), false, `${label} must NOT emit property="og:url"`);
    }

    // Valid ctx.url-only routes with query params continue returning 200 with canonical
    const validUrlOnly = await ssrMod.render(
      { url: new URL('https://nulweld.dev/playground?tab=tokens') },
      { siteUrl: 'https://nulweld.dev' },
    );
    assert.equal(validUrlOnly.status, 200);
    assert.ok(validUrlOnly.html.includes('--color-primary-default'));
    assert.ok(validUrlOnly.head.includes('rel="canonical" href="https://nulweld.dev/playground"'));

    // 3. M-26: Locale/timezone-deterministic formatting (formatNumber + UTC formatDate, zero bare toLocaleString in runtime code)
    const expectedEn11100 = new Intl.NumberFormat('en').format(11100);
    const expectedDe11100 = new Intl.NumberFormat('de').format(11100);
    assert.ok(
      acceptLangOnlyDoc.html.includes(`${expectedEn11100} req/s`),
      `Home EN SSR must format throughput with i18n.formatNumber (${expectedEn11100} req/s)`,
    );
    assert.ok(
      cookieDeDoc.html.includes(`${expectedDe11100} req/s`),
      `Home DE SSR must format throughput with i18n.formatNumber (${expectedDe11100} req/s)`,
    );

    const expectedEn10000 = new Intl.NumberFormat('en').format(10000);
    const expectedDe10000 = new Intl.NumberFormat('de').format(10000);
    const vsEnDoc = await ssrMod.render({ pathname: '/components/virtual-scroll' }, { siteUrl: 'https://nulweld.dev' });
    const vsDeDoc = await ssrMod.render(
      { pathname: '/components/virtual-scroll', cookies: { 'nw-locale': 'de' } },
      { siteUrl: 'https://nulweld.dev' },
    );
    assert.ok(vsEnDoc.html.includes(`${expectedEn10000} total rows`));
    assert.ok(vsDeDoc.html.includes(`${expectedDe10000} total rows`));

    const i18nDocEn = await ssrMod.render({ pathname: '/docs/router-i18n-http' }, { siteUrl: 'https://nulweld.dev' });
    const i18nDocDe = await ssrMod.render(
      { pathname: '/docs/router-i18n-http', cookies: { 'nw-locale': 'de' } },
      { siteUrl: 'https://nulweld.dev' },
    );
    const sampleDate = new Date('2026-06-15T10:30:00Z');
    const expectedDateEn = new Intl.DateTimeFormat('en', { dateStyle: 'medium', timeZone: 'UTC' }).format(sampleDate);
    const expectedDateDe = new Intl.DateTimeFormat('de', { dateStyle: 'medium', timeZone: 'UTC' }).format(sampleDate);
    assert.ok(i18nDocEn.html.includes(expectedDateEn), `I18nMiniDemo EN must render UTC date "${expectedDateEn}"`);
    assert.ok(i18nDocDe.html.includes(expectedDateDe), `I18nMiniDemo DE must render UTC date "${expectedDateDe}"`);

    const liveDemosSrc = fs.readFileSync(path.join(DEMO_DIR, 'components', 'live-demos.tsx'), 'utf8');
    assert.match(liveDemosSrc, /formatDate\s*\(\s*sampleDate\s*,\s*\{\s*dateStyle:\s*'medium'\s*,\s*timeZone:\s*'UTC'\s*\}\s*\)/);
    assert.doesNotMatch(liveDemosSrc, /\.toLocaleString\s*\(/, 'live-demos.tsx must not use bare .toLocaleString()');
    const compsPageSrc = fs.readFileSync(path.join(DEMO_DIR, 'pages', 'components.tsx'), 'utf8');
    assert.doesNotMatch(compsPageSrc, /\.toLocaleString\s*\(/, 'pages/components.tsx must not use bare .toLocaleString()');
    const homePageSrc = fs.readFileSync(path.join(DEMO_DIR, 'pages', 'home.tsx'), 'utf8');
    assert.doesNotMatch(
      homePageSrc.slice(homePageSrc.indexOf('export class HomePage')),
      /\.toLocaleString\s*\(/,
      'HomePage runtime code must not use bare .toLocaleString()',
    );

    // 4. L-15: SiteFooter renders /sitemap.xml link in SSR deployment (with siteUrl) and omits it in SPA dev mode
    assert.ok(
      acceptLangOnlyDoc.html.includes('href="/sitemap.xml"'),
      'SSR deployment with siteUrl must include /sitemap.xml footer link',
    );
    const spaDoc = await appMod.createDemoApp({ mode: 'memory', initialPath: '/', stylesHref: null }).renderDocument();
    assert.equal(
      spaDoc.html.includes('href="/sitemap.xml"'),
      false,
      'SPA mode without SSR state siteUrl must omit /sitemap.xml footer link',
    );
    assert.ok(spaDoc.html.includes('href="/llms.txt"'));

    // 5. M-24 (SpotlightCard rAF cancellation on pointerleave + non-rAF fallback) & M-26 (ReactiveScalerCard) & L-15 hydration
    await withMockDOM(async ({ document }) => {
      const prevWin = globalThis.window;
      const prevRaf = globalThis.requestAnimationFrame;
      const prevCaf = globalThis.cancelAnimationFrame;

      const rafQueue = new Map();
      let nextRafId = 1;
      const canceledIds = [];

      globalThis.window = /** @type {any} */ ({
        location: { pathname: '/', search: '', hash: '', href: 'http://localhost:3000/' },
        history: { pushState() {}, replaceState() {} },
        scrollTo() {},
        matchMedia: () => ({ matches: false }),
        addEventListener() {},
        removeEventListener() {},
      });

      try {
        // 5a. SpotlightCard with rAF: pointerleave cancels queued frame so glow never gets stuck ON
        globalThis.requestAnimationFrame = (fn) => {
          const id = nextRafId++;
          rafQueue.set(id, fn);
          return id;
        };
        globalThis.cancelAnimationFrame = (id) => {
          canceledIds.push(id);
          rafQueue.delete(id);
        };

        const scRoot = document.createElement('div');
        document.body.appendChild(scRoot);
        const { render: vdomRender } = await import(pathToFileURL(path.join(ROOT_DIR, 'packages/core/index.js')).href);
        vdomRender(h(motionMod.SpotlightCard, null, 'Card body'), scRoot);
        const cardHost = scRoot.querySelector('.nw-spotlight-card');
        const glowEl = scRoot.querySelector('.nw-spotlight-glow');
        assert.ok(cardHost && glowEl, 'SpotlightCard must render host and glow span');
        cardHost.getBoundingClientRect = () => ({ left: 100, top: 50, width: 300, height: 200 });

        // Move queues rAF #1, leave cancels rAF #1 before flush
        cardHost.dispatchEvent({ type: 'pointermove', clientX: 140, clientY: 90 });
        assert.equal(rafQueue.size, 1, 'pointermove must schedule a single rAF');
        cardHost.dispatchEvent({ type: 'pointerleave' });
        assert.deepEqual(canceledIds, [1], 'pointerleave must cancel pending rAF');
        assert.equal(glowEl.style.opacity, '0', 'pointerleave must hide glow');
        for (const fn of [...rafQueue.values()]) fn();
        assert.equal(glowEl.style.opacity, '0', 'No stale rAF may re-enable glow after pointerleave');

        // Subsequent pointermove + flush activates glow cleanly
        cardHost.dispatchEvent({ type: 'pointermove', clientX: 165, clientY: 110 });
        assert.equal(rafQueue.size, 1);
        for (const [id, fn] of [...rafQueue.entries()]) {
          rafQueue.delete(id);
          fn();
        }
        assert.equal(glowEl.style.opacity, '1');
        assert.equal(glowEl.style.transform, 'translate3d(65px, 60px, 0) translate(-50%, -50%)');

        // 5b. SpotlightCard without requestAnimationFrame: must NOT deadlock on rafId = 0
        globalThis.requestAnimationFrame = undefined;
        globalThis.cancelAnimationFrame = undefined;
        cardHost.dispatchEvent({ type: 'pointermove', clientX: 112, clientY: 74 });
        assert.equal(glowEl.style.transform, 'translate3d(12px, 24px, 0) translate(-50%, -50%)');
        assert.equal(glowEl.style.opacity, '1');
        cardHost.dispatchEvent({ type: 'pointermove', clientX: 188, clientY: 130 });
        assert.equal(
          glowEl.style.transform,
          'translate3d(88px, 80px, 0) translate(-50%, -50%)',
          'Subsequent pointermove without rAF must update glow transform (no rafId=0 deadlock)',
        );
        cardHost.dispatchEvent({ type: 'pointerleave' });
        assert.equal(glowEl.style.opacity, '0');
        vdomRender(null, scRoot);

        // 5c. ReactiveScalerCard formats rps via injected I18N_TOKEN in DE locale
        const rsRoot = document.createElement('div');
        document.body.appendChild(rsRoot);
        const rsApp = appMod.createDemoApp({ mode: 'memory', initialPath: '/docs/core-signals', locale: 'de', stylesHref: null });
        await rsApp.inject(ROUTER_TOKEN).isReady();
        rsApp.mount(rsRoot);
        const compModeBtn = rsRoot.querySelectorAll('button').find((b) => b.textContent.trim() === '@Component');
        assert.ok(compModeBtn, 'SignalsMiniDemo must expose @Component toggle button');
        compModeBtn.dispatchEvent({ type: 'click' });
        assert.ok(
          rsRoot.textContent.includes(`${expectedDe11100} req/s`),
          `ReactiveScalerCard in DE locale must render "${expectedDe11100} req/s"`,
        );
        rsApp.unmount();

        // 5d. L-15 client mount parity: without SSR state -> no sitemap link; with SSR state siteUrl -> renders sitemap link
        const spaFooterRoot = document.createElement('div');
        document.body.appendChild(spaFooterRoot);
        const spaClientApp = appMod.createDemoApp({ mode: 'memory', initialPath: '/', stylesHref: null });
        spaClientApp.mount(spaFooterRoot);
        assert.equal(spaFooterRoot.querySelector('a[href="/sitemap.xml"]'), null, 'SPA client footer must omit /sitemap.xml');
        spaClientApp.unmount();

        globalThis.window.__NULWELD_SSR_STATE__ = { theme: 'dark', locale: 'en', siteUrl: 'https://nulweld.dev' };
        const ssrFooterRoot = document.createElement('div');
        document.body.appendChild(ssrFooterRoot);
        const ssrClientApp = appMod.createDemoApp({ mode: 'memory', initialPath: '/', stylesHref: null });
        ssrClientApp.mount(ssrFooterRoot);
        assert.ok(
          ssrFooterRoot.querySelector('a[href="/sitemap.xml"]'),
          'Hydrated SSR client footer with ssrState.siteUrl must render /sitemap.xml',
        );
        ssrClientApp.unmount();
        delete globalThis.window.__NULWELD_SSR_STATE__;
      } finally {
        if (prevWin === undefined) delete globalThis.window;
        else globalThis.window = prevWin;
        if (prevRaf === undefined) delete globalThis.requestAnimationFrame;
        else globalThis.requestAnimationFrame = prevRaf;
        if (prevCaf === undefined) delete globalThis.cancelAnimationFrame;
        else globalThis.cancelAnimationFrame = prevCaf;
      }
    });
  } finally {
    fs.rmSync(mirrorDir, { recursive: true, force: true });
  }
});

test('demo/: M-9..M-14 & L-7/L-9..L-12 regressions — JSONC tokenizer, header view-transition, reduced-motion delays, docs accuracy, boundary checker, MCP count, showcase DTO, and package deps', async () => {
  const scssPath = path.join(DEMO_DIR, 'styles.scss');
  const compiledCss = compileScss(fs.readFileSync(scssPath, 'utf8'), scssPath, {
    rootDir: DEMO_DIR,
  }).css;

  // M-10: view-transition-name must live on .nw-navbar, NEVER on .nw-header-wrap (avoids Backdrop Root breaking blur & mobile drawer morphing)
  const headerWrapRule = compiledCss.match(/(?:^|\n)\.nw-header-wrap\s*\{([^}]*)\}/);
  assert.ok(headerWrapRule, 'Compiled styles.scss must define .nw-header-wrap');
  assert.doesNotMatch(
    headerWrapRule[1],
    /view-transition-name\s*:/i,
    '.nw-header-wrap must NOT declare view-transition-name',
  );
  const navbarRule = compiledCss.match(/(?:^|\n)\.nw-navbar\s*\{([^}]*)\}/);
  assert.ok(navbarRule, 'Compiled styles.scss must define .nw-navbar');
  assert.match(
    navbarRule[1],
    /view-transition-name\s*:\s*nw-site-header\s*;/i,
    '.nw-navbar must declare view-transition-name: nw-site-header',
  );

  // L-7: prefers-reduced-motion: reduce must zero animation-delay & transition-delay; .nw-pipeline-row entrance animation gated on no-preference
  const reducedMotionIdx = compiledCss.indexOf('@media (prefers-reduced-motion: reduce)');
  assert.ok(reducedMotionIdx !== -1, 'Compiled styles.scss must contain @media (prefers-reduced-motion: reduce)');
  const reducedMotionBlock = compiledCss.slice(reducedMotionIdx);
  assert.match(reducedMotionBlock, /animation-delay:\s*0ms\s*!important\s*;/);
  assert.match(reducedMotionBlock, /transition-delay:\s*0ms\s*!important\s*;/);

  const pipelineBaseRule = compiledCss.match(/\.nw-pipeline-row\s*\{([^}]*)\}/);
  assert.ok(pipelineBaseRule, 'Compiled styles.scss must define .nw-pipeline-row');
  assert.doesNotMatch(
    pipelineBaseRule[1],
    /animation\s*:/i,
    '.nw-pipeline-row base rule must not unconditionally set animation outside prefers-reduced-motion: no-preference',
  );
  assert.match(
    compiledCss,
    /@media\s*\(prefers-reduced-motion:\s*no-preference\)\s*\{[\s\S]*?\.nw-pipeline-row\s*\{[^}]*animation:\s*nw-swap-in[\s\S]*?\.nw-pipeline-row:nth-child\(8\)\s*\{[^}]*animation-delay:\s*320ms/,
    '.nw-pipeline-row entrance animation and nth-child delays must be wrapped in @media (prefers-reduced-motion: no-preference)',
  );

  const mirrorDir = buildCompiledDemoMirror();
  try {
    const appMod = await import(pathToFileURL(path.join(mirrorDir, 'app.mjs')).href);
    const codeBlockMod = await import(pathToFileURL(path.join(mirrorDir, 'components/code-block.mjs')).href);
    const docsMod = await import(pathToFileURL(path.join(mirrorDir, 'data/docs.mjs')).href);
    const pkgsMod = await import(pathToFileURL(path.join(mirrorDir, 'data/packages.mjs')).href);
    const { s } = await import(pathToFileURL(path.join(ROOT_DIR, 'packages/schema/index.js')).href);

    // M-9: JSONC // comments (including @workspace/*) tokenize as line comments and preserve .nw-tok-prop tokens + "https://..." strings
    const homeSrc = fs.readFileSync(path.join(DEMO_DIR, 'pages', 'home.tsx'), 'utf8');
    const wsMatch = homeSrc.match(/const SHOWCASE_WORKSPACE = `([\s\S]*?)`;/);
    assert.ok(wsMatch, 'SHOWCASE_WORKSPACE snippet must exist in apps/demo/pages/home.tsx');
    const wsCode = wsMatch[1];
    const wsTokens = codeBlockMod.tokenizeCode(wsCode, 'json');
    assert.ok(
      wsTokens.some((tok) => tok.kind === 'prop' && tok.text === '"workspace"'),
      'SHOWCASE_WORKSPACE must emit prop token for "workspace" (not swallowed by /* block comment)',
    );
    assert.ok(
      wsTokens.some((tok) => tok.kind === 'prop' && tok.text === '"importPath"'),
      'SHOWCASE_WORKSPACE must emit prop token for "importPath"',
    );
    const cmtTokens = wsTokens.filter((tok) => tok.kind === 'cmt');
    assert.equal(cmtTokens.length, 2, 'SHOWCASE_WORKSPACE should have exactly 2 // comment header lines');
    assert.ok(cmtTokens.every((tok) => !tok.text.includes('\n')), 'JSONC // comments must not span past newline');

    // Rendered CodeBlock HTML for SHOWCASE_WORKSPACE must emit .nw-tok-prop spans (not one .nw-tok-cmt blob)
    const { createApp } = await import(pathToFileURL(path.join(ROOT_DIR, 'packages/core/index.js')).href);
    const { createI18n } = await import(pathToFileURL(path.join(ROOT_DIR, 'packages/i18n/index.js')).href);
    const wsRendered = createApp(() =>
      h(codeBlockMod.CodeBlock, { code: wsCode, language: 'json', title: 'nulweld.json' }),
    )
      .use(createI18n({ locale: 'en', messages: { en: { SITE: { COPY: 'Copy', COPIED: 'Copied' }, DOCS: { WRAP_CODE: 'Wrap', NOWRAP_CODE: 'No wrap' } } } }))
      .renderToString();
    assert.ok(wsRendered.includes('nw-tok-prop'), 'Rendered SHOWCASE_WORKSPACE must emit .nw-tok-prop spans');
    assert.ok(wsRendered.includes('&quot;workspace&quot;') || wsRendered.includes('"workspace"'));
    assert.ok(wsRendered.includes('nw-tok-cmt'), 'Rendered SHOWCASE_WORKSPACE must highlight JSONC // comments');

    // /docs/workspace-monorepo JSONC block (docs.ts:257-289) also renders .nw-tok-prop spans cleanly
    const wsDocsHtml = (
      await appMod
        .createDemoApp({ mode: 'memory', initialPath: '/docs/workspace-monorepo', stylesHref: null })
        .renderDocument()
    ).html;
    assert.ok(wsDocsHtml.includes('nw-tok-prop'), '/docs/workspace-monorepo JSONC blocks must render .nw-tok-prop spans');

    // String URLs with // inside JSON remain strings, never comments
    const urlTokens = codeBlockMod.tokenizeCode('{ "homepage": "https://nulweld.dev" }', 'json');
    assert.ok(urlTokens.some((tok) => tok.kind === 'prop' && tok.text === '"homepage"'));
    assert.ok(urlTokens.some((tok) => tok.kind === 'str' && tok.text === '"https://nulweld.dev"'));
    assert.equal(urlTokens.some((tok) => tok.kind === 'cmt'), false);

    // M-11: Full-stack realtime-tickets snippet requests two separate single-use tickets & attaches Authorization: Bearer
    const fullstackArticle = docsMod.findDocBySlug('fullstack-ssr-architecture');
    assert.ok(fullstackArticle);
    const rtSection = fullstackArticle.sections.find((sec) => sec.id === 'realtime-tickets');
    assert.ok(rtSection?.code?.source);
    assert.match(
      rtSection.code.source,
      /Promise\.all\(\[\s*api\.issueRealtimeTicket\(\)\s*,\s*api\.issueRealtimeTicket\(\)\s*,?\s*\]\)/,
      'realtime-tickets must issue two separate single-use tickets (one for WS, one for SSE)',
    );
    assert.match(rtSection.code.source, /onRequest\s*\(/, 'realtime-tickets must demonstrate onRequest header attachment');
    assert.match(rtSection.code.source, /Authorization/, 'realtime-tickets must note Authorization Bearer header');
    assert.match(rtSection.code.source, /Bearer/, 'realtime-tickets must note Bearer auth token');

    // M-12: Both WebAppModule.forRootAsync examples import OrdersModule/OrdersService and pass imports: [OrdersModule]
    const serverArticle = docsMod.findDocBySlug('server-kernel');
    assert.ok(serverArticle);
    const lifecycleSection = serverArticle.sections.find((sec) => sec.id === 'lifecycle-ssr-hosting');
    const singlePortSection = fullstackArticle.sections.find((sec) => sec.id === 'single-port-ssr');
    for (const [label, sec] of [
      ['server-kernel#lifecycle-ssr-hosting', lifecycleSection],
      ['fullstack-ssr-architecture#single-port-ssr', singlePortSection],
    ]) {
      const code = sec?.code?.source || '';
      assert.match(code, /import\s*\{[^}]*\bOrdersModule\b[^}]*\}/, `${label} must import OrdersModule`);
      assert.match(code, /import\s*\{[^}]*\bOrdersService\b[^}]*\}/, `${label} must import OrdersService`);
      assert.match(
        code,
        /WebAppModule\.forRootAsync\(\{[\s\S]*?imports:\s*\[\s*OrdersModule\s*\][\s\S]*?inject:\s*\[\s*OrdersService\s*\]/,
        `${label} must declare imports: [OrdersModule] inside WebAppModule.forRootAsync`,
      );
    }

    // M-13: Standalone backend commands & getting-started#scaffold preset table match init.mjs
    const standaloneSection = serverArticle.sections.find((sec) => sec.id === 'standalone-backend');
    const standaloneCode = standaloneSection?.code?.source || '';
    assert.ok(standaloneCode.includes('npx nulweld init my-api --preset backend && cd my-api'));
    assert.ok(standaloneCode.includes('npx nulweld server my-api --watch --port 3000'));
    assert.ok(standaloneCode.includes('npx nulweld build my-api && NODE_ENV=production node dist/apps/my-api/main.js'));
    assert.equal(standaloneCode.includes('dist/apps/api/server/main.js'), false);

    const gettingStartedArticle = docsMod.findDocBySlug('getting-started');
    const scaffoldSection = gettingStartedArticle?.sections.find((sec) => sec.id === 'scaffold');
    const scaffoldByApi = new Map((scaffoldSection?.apiTable || []).map((r) => [r.api, r]));
    assert.equal(scaffoldByApi.get('--preset frontend')?.signature, 'apps/<name> (browser)');
    assert.equal(scaffoldByApi.get('--preset backend')?.signature, 'apps/<name> (node)');
    assert.equal(
      scaffoldByApi.get('--preset fullstack')?.signature,
      'apps/<name>-web + apps/<name>-api + libs/<name>-shared',
    );
    assert.match(scaffoldByApi.get('--preset fullstack')?.notes || '', /@<scope>\/<name>-shared/);

    // M-14: EnvSchema must not call .strict() when parsing process.env
    const schemaArticle = docsMod.findDocBySlug('schema-validation');
    const fluentSection = schemaArticle?.sections.find((sec) => sec.id === 'fluent-schemas');
    const fluentCode = fluentSection?.code?.source || '';
    assert.ok(fluentCode.includes('EnvSchema.safeParse(process.env)'));
    assert.equal(fluentCode.includes('.strict()'), false, 'EnvSchema parsed against process.env must not use .strict()');
    const EnvSchemaRuntime = s.object({
      NODE_ENV: s.enum(['development', 'test', 'production']).default('development'),
      PORT: s.coerce.number().int().min(1).max(65535).default(3000),
      DATABASE_PATH: s.string().min(1).default('./data/app.sqlite'),
    });
    const envRes = EnvSchemaRuntime.safeParse({ PATH: '/usr/bin', HOME: '/tmp', PORT: '4000' });
    assert.equal(envRes.ok, true, 'Non-strict EnvSchema must accept real OS process.env with extra keys');

    // L-10: Home reports 7 MCP workspace tools & docs.ts notes --allow-write on nulweld_db_status
    const homeDoc = await appMod
      .createDemoApp({ mode: 'memory', initialPath: '/', stylesHref: null })
      .renderDocument();
    assert.ok(homeDoc.html.includes('stdio ready · 7 workspace tools'), 'Home must report 7 MCP workspace tools');
    assert.equal(homeDoc.html.includes('8 workspace tools'), false, 'Stale "8 workspace tools" must be removed');

    const aiArticle = docsMod.findDocBySlug('ai-mcp-workflows');
    const dbStatusRow = aiArticle?.sections
      .find((sec) => sec.id === 'mcp-server')
      ?.apiTable?.find((r) => r.api === 'nulweld_db_status');
    assert.ok(dbStatusRow, 'Expected nulweld_db_status row in MCP API table');
    assert.match(dbStatusRow.notes, /--allow-write/, 'nulweld_db_status row must note --allow-write requirement');

    // L-11: SHOWCASE_FRONTEND must not import non-existent unused ReleaseDto
    assert.doesNotMatch(homeSrc, /\bReleaseDto\b/, 'Non-existent ReleaseDto import must be removed from home.tsx');
    const feMatch = homeSrc.match(/const SHOWCASE_FRONTEND = `([\s\S]*?)`;/);
    assert.ok(feMatch, 'SHOWCASE_FRONTEND must exist in apps/demo/pages/home.tsx');
    if (feMatch[1].includes('CreateReleaseDto')) {
      const refs = feMatch[1].match(/\bCreateReleaseDto\b/g) || [];
      assert.ok(refs.length >= 2, 'Imported CreateReleaseDto in SHOWCASE_FRONTEND must actually be used');
    }

    // L-12: NULWELD_PACKAGES dependsOn matches real package.json peerDependencies
    assert.deepEqual(pkgsMod.getPackageById('orm')?.dependsOn, ['schema']);
    assert.deepEqual(pkgsMod.getPackageById('devtools')?.dependsOn, [
      'core',
      'server',
      'orm',
      'schema',
      'components',
      'styles',
    ]);
    assert.deepEqual(pkgsMod.getPackageById('admin')?.dependsOn, ['server', 'orm', 'schema', 'styles']);

    // L-9: WorkspaceBoundaryMiniDemo reports accurate audit code/rule for node:crypto
    await withMockDOM(async ({ document }) => {
      const prevWin = globalThis.window;
      globalThis.window = /** @type {any} */ ({
        location: { pathname: '/', search: '', hash: '', href: 'http://localhost:3000/' },
        history: { pushState() {}, replaceState() {} },
        scrollTo() {},
        addEventListener() {},
        removeEventListener() {},
      });
      try {
        const wbRoot = document.createElement('div');
        document.body.appendChild(wbRoot);
        const wbApp = appMod.createDemoApp({
          mode: 'memory',
          initialPath: '/docs/shared-libs-boundaries',
          stylesHref: null,
        });
        await wbApp.inject(ROUTER_TOKEN).isReady();
        wbApp.mount(wbRoot);

        // Select node:crypto from browser project erp-web -> unmapped_import + Blocked by nulweld audit.
        const selects = wbRoot.querySelectorAll('nc-select');
        const srcSelect = selects[selects.length - 2];
        const impSelect = selects[selects.length - 1];
        assert.ok(srcSelect && impSelect, 'WorkspaceBoundaryMiniDemo selects must exist');
        impSelect.dispatchEvent({ type: 'click', stopPropagation() {} });
        const cryptoOpt = wbRoot
          .querySelectorAll('.nc-select-option')
          .find((o) => o.textContent.trim() === 'node:crypto');
        assert.ok(cryptoOpt, 'Import selector must include node:crypto option');
        cryptoOpt.dispatchEvent({ type: 'click', stopPropagation() {} });

        assert.ok(wbRoot.textContent.includes('unmapped_import'), 'node:crypto in browser must report unmapped_import');
        assert.ok(wbRoot.textContent.includes('nulweld audit (runtime boundary)'));
        assert.ok(wbRoot.textContent.includes('Blocked by nulweld audit.'));
        assert.equal(wbRoot.textContent.includes('browser_node_import'), false);
        assert.equal(wbRoot.textContent.includes('nulweld/no-node-in-browser'), false);

        // Switch source to erp-api (runtime: node) -> PASS with accurate rule name
        srcSelect.dispatchEvent({ type: 'click', stopPropagation() {} });
        const apiOpt = wbRoot
          .querySelectorAll('.nc-select-option')
          .find((o) => o.textContent.includes('apps/erp-api'));
        assert.ok(apiOpt, 'Source selector must include apps/erp-api option');
        apiOpt.dispatchEvent({ type: 'click', stopPropagation() {} });

        assert.ok(wbRoot.textContent.includes('Boundary Passed'));
        assert.ok(wbRoot.textContent.includes('nulweld audit (runtime boundary)'));
        assert.equal(wbRoot.textContent.includes('nulweld/runtime-containment'), false);
        wbApp.unmount();

        // L-12: Home Full-Stack Lifecycle Flow tablist ARIA semantics & keyboard navigation
        const flowRoot = document.createElement('div');
        document.body.appendChild(flowRoot);
        const flowApp = appMod.createDemoApp({ mode: 'memory', initialPath: '/', stylesHref: null });
        await flowApp.inject(ROUTER_TOKEN).isReady();
        flowApp.mount(flowRoot);

        const flowTablist = flowRoot.querySelector('.nw-flow-nodes');
        assert.ok(flowTablist, 'Home flow tablist must exist');
        assert.equal(flowTablist.getAttribute('role'), 'tablist');
        const flowTabs = flowTablist.querySelectorAll('button[role="tab"]');
        assert.ok(flowTabs.length >= 4, 'Expected multiple flow lifecycle stage tabs');

        const flowPanel = () => flowRoot.querySelector('.nw-flow-inspector');
        assert.equal(flowPanel().getAttribute('id'), 'nw-flow-panel');
        assert.equal(flowPanel().getAttribute('role'), 'tabpanel');
        assert.equal(flowPanel().getAttribute('aria-labelledby'), flowTabs[0].getAttribute('id'));

        assert.equal(flowTabs[0].getAttribute('id'), 'nw-flow-tab-ui');
        assert.equal(flowTabs[0].getAttribute('aria-selected'), 'true');
        assert.equal(flowTabs[0].getAttribute('aria-controls'), 'nw-flow-panel');
        assert.equal(flowTabs[0].getAttribute('tabindex'), '0');
        assert.equal(flowTabs[1].getAttribute('tabindex'), '-1');

        // ArrowRight moves to stage 2 and moves DOM focus + roving tabindex
        flowTabs[0].focus();
        flowTabs[0].dispatchEvent({ type: 'keydown', key: 'ArrowRight', preventDefault() {} });
        assert.equal(flowTabs[1].getAttribute('aria-selected'), 'true');
        assert.equal(flowTabs[1].getAttribute('tabindex'), '0');
        assert.equal(flowTabs[0].getAttribute('tabindex'), '-1');
        assert.equal(document.activeElement, flowTabs[1]);
        assert.equal(flowPanel().getAttribute('aria-labelledby'), flowTabs[1].getAttribute('id'));

        // End jumps to last tab, ArrowRight wraps to first tab, ArrowLeft wraps to last tab, Home jumps to first
        const lastIdx = flowTabs.length - 1;
        flowTabs[1].dispatchEvent({ type: 'keydown', key: 'End', preventDefault() {} });
        assert.equal(flowTabs[lastIdx].getAttribute('aria-selected'), 'true');
        assert.equal(document.activeElement, flowTabs[lastIdx]);
        assert.equal(flowPanel().getAttribute('aria-labelledby'), flowTabs[lastIdx].getAttribute('id'));

        flowTabs[lastIdx].dispatchEvent({ type: 'keydown', key: 'ArrowRight', preventDefault() {} });
        assert.equal(flowTabs[0].getAttribute('aria-selected'), 'true');
        assert.equal(document.activeElement, flowTabs[0]);

        flowTabs[0].dispatchEvent({ type: 'keydown', key: 'ArrowLeft', preventDefault() {} });
        assert.equal(flowTabs[lastIdx].getAttribute('aria-selected'), 'true');
        assert.equal(document.activeElement, flowTabs[lastIdx]);

        flowTabs[lastIdx].dispatchEvent({ type: 'keydown', key: 'Home', preventDefault() {} });
        assert.equal(flowTabs[0].getAttribute('aria-selected'), 'true');
        assert.equal(document.activeElement, flowTabs[0]);
        assert.equal(flowPanel().getAttribute('aria-labelledby'), 'nw-flow-tab-ui');

        flowApp.unmount();
      } finally {
        if (prevWin === undefined) delete globalThis.window;
        else globalThis.window = prevWin;
      }
    });
  } finally {
    fs.rmSync(mirrorDir, { recursive: true, force: true });
  }
});

test('demo/: 240Hz+ smoothness invariants — zero GPU blur/paint loops, zero-VDOM-diff Reveal with shared listener cleanup, cached SpotlightCard rect, and isolated HomePage islands', async () => {
  const scssPath = path.join(DEMO_DIR, 'styles.scss');
  const compiledCss = compileScss(fs.readFileSync(scssPath, 'utf8'), scssPath, {
    rootDir: DEMO_DIR,
  }).css;

  // 1. Compiled CSS must not animate filter: blur(...), background-position, or stroke-dashoffset
  assert.doesNotMatch(
    compiledCss,
    /(?<![a-z-])filter\s*:\s*blur\s*\(/i,
    'styles.scss must not apply filter: blur(...) (destroys 240Hz GPU frame budgets)',
  );
  assert.doesNotMatch(
    compiledCss,
    /\bbackground-position\s*:/i,
    'styles.scss must not animate background-position (triggers per-frame main-thread paint)',
  );
  assert.doesNotMatch(
    compiledCss,
    /\bstroke-dashoffset\s*:/i,
    'styles.scss must not animate stroke-dashoffset (triggers per-frame SVG paint)',
  );
  assert.match(
    compiledCss,
    /@supports\s*\(\s*animation-timeline:\s*scroll\(\)\s*\)/i,
    'ReadingProgressBar must include compositor-native CSS scroll-driven animation fast-path',
  );
  assert.match(
    compiledCss,
    /\.nw-section\s*\{[^}]*content-visibility:\s*auto/i,
    '.nw-section must use content-visibility: auto for off-screen layout/paint culling',
  );

  const mirrorDir = buildCompiledDemoMirror();
  try {
    const appMod = await import(pathToFileURL(path.join(mirrorDir, 'app.mjs')).href);
    const motionMod = await import(pathToFileURL(path.join(mirrorDir, 'components/motion.mjs')).href);
    const { render: vdomRender } = await import(pathToFileURL(path.join(ROOT_DIR, 'packages/core/index.js')).href);

    await withMockDOM(async ({ document }) => {
      const prevWin = globalThis.window;
      const prevIO = globalThis.IntersectionObserver;
      const prevRaf = globalThis.requestAnimationFrame;
      const prevCaf = globalThis.cancelAnimationFrame;

      /** @type {Map<string, Set<Function>>} */
      const listeners = new Map();
      let revealedTop = 2000;
      let scrollY = 0;

      globalThis.window = /** @type {any} */ ({
        innerHeight: 900,
        get scrollY() {
          return scrollY;
        },
        location: { pathname: '/', search: '', hash: '', href: 'http://localhost:3000/' },
        history: { pushState() {}, replaceState() {} },
        scrollTo() {},
        matchMedia: () => ({ matches: false }),
        addEventListener(type, fn) {
          if (!listeners.has(type)) listeners.set(type, new Set());
          listeners.get(type).add(fn);
        },
        removeEventListener(type, fn) {
          listeners.get(type)?.delete(fn);
        },
      });
      globalThis.IntersectionObserver = /** @type {any} */ (
        class MockIO {
          observe() {}
          disconnect() {}
        }
      );
      globalThis.requestAnimationFrame = undefined;
      globalThis.cancelAnimationFrame = undefined;

      const origCreate = document.createElement.bind(document);
      document.createElement = (tag) => {
        const el = origCreate(tag);
        el.getBoundingClientRect = () => {
          const cls = el.getAttribute('class') || '';
          if (cls.includes('nw-reveal')) {
            return { top: revealedTop, left: 0, width: 1000, height: 400 };
          }
          return { top: 0, left: 0, width: 1000, height: 400 };
        };
        return el;
      };

      try {
        // 2. Shared Reveal listener: 6 Reveal blocks share 1 scroll listener and detach it once revealed
        const root = document.createElement('div');
        document.body.appendChild(root);
        const app = appMod.createDemoApp({ mode: 'memory', initialPath: '/', stylesHref: null });
        await app.inject(ROUTER_TOKEN).isReady();
        app.mount(root);

        // SiteHeader (1) + shared Reveal dispatcher (1) = 2 scroll listeners total (not 7!)
        assert.equal(
          (listeners.get('scroll') || new Set()).size,
          2,
          '6 Reveal blocks must share a single window scroll listener alongside SiteHeader',
        );

        // SiteHeader toggles scrolled class directly on scroll > 12px without breaking navbar
        const headerEl = root.querySelector('.nw-header-wrap');
        assert.ok(headerEl);
        assert.equal(headerEl.classList.contains('nw-header-wrap--scrolled'), false);
        scrollY = 48;
        revealedTop = -200;
        for (const fn of [...(listeners.get('scroll') || [])]) fn();
        assert.equal(headerEl.classList.contains('nw-header-wrap--scrolled'), true);

        // Once all Reveal blocks are visible, the shared Reveal scroll listener detaches completely
        assert.equal(
          (listeners.get('scroll') || new Set()).size,
          1,
          'Shared Reveal scroll listener must detach once all sections are revealed',
        );

        // Hero slider isolated island updates throughput & replicas cleanly
        const incBtn = root.querySelector('button[aria-label="Increase replicas"]');
        assert.ok(incBtn, 'HeroClusterScaler increase button must exist');
        incBtn.dispatchEvent({ type: 'click' });
        assert.equal(root.querySelector('.nw-mini-scaler-num')?.textContent, '7');

        app.unmount();

        // 3. SpotlightCard caches getBoundingClientRect across consecutive pointermoves until scroll/leave
        const scRoot = document.createElement('div');
        document.body.appendChild(scRoot);
        vdomRender(h(motionMod.SpotlightCard, null, 'Card'), scRoot);
        const host = scRoot.querySelector('.nw-spotlight-card');
        const glow = scRoot.querySelector('.nw-spotlight-glow');
        assert.ok(host && glow);

        let rectReads = 0;
        host.getBoundingClientRect = () => {
          rectReads++;
          return { left: 100, top: 50, width: 300, height: 200 };
        };

        host.dispatchEvent({ type: 'pointermove', clientX: 120, clientY: 70 });
        host.dispatchEvent({ type: 'pointermove', clientX: 150, clientY: 90 });
        host.dispatchEvent({ type: 'pointermove', clientX: 180, clientY: 110 });
        assert.equal(rectReads, 1, 'SpotlightCard must read getBoundingClientRect once per hover session');
        assert.equal(glow.style.transform, 'translate3d(80px, 60px, 0) translate(-50%, -50%)');

        // Scroll invalidates cached rect so next pointermove re-measures accurately
        for (const fn of [...(listeners.get('scroll') || [])]) fn();
        host.dispatchEvent({ type: 'pointermove', clientX: 190, clientY: 120 });
        assert.equal(rectReads, 2, 'Scroll must invalidate SpotlightCard cached rect');

        host.dispatchEvent({ type: 'pointerleave' });
        assert.equal((listeners.get('scroll') || new Set()).size, 0, 'pointerleave must detach SpotlightCard scroll invalidator');
        vdomRender(null, scRoot);
      } finally {
        if (prevWin === undefined) delete globalThis.window;
        else globalThis.window = prevWin;
        if (prevIO === undefined) delete globalThis.IntersectionObserver;
        else globalThis.IntersectionObserver = prevIO;
        if (prevRaf === undefined) delete globalThis.requestAnimationFrame;
        else globalThis.requestAnimationFrame = prevRaf;
        if (prevCaf === undefined) delete globalThis.cancelAnimationFrame;
        else globalThis.cancelAnimationFrame = prevCaf;
      }
    });
  } finally {
    fs.rmSync(mirrorDir, { recursive: true, force: true });
  }
});

test('demo/ & npm manifests: public GitHub + npm URLs on every package, README, and CTA across site', async () => {
  const expectedRepoUrl = 'git+https://github.com/subotin94/Nulweld.git';
  const expectedBugsUrl = 'https://github.com/subotin94/Nulweld/issues';
  const expectedGithubHref = 'https://github.com/subotin94/Nulweld';
  const expectedNpmHref = 'https://www.npmjs.com/package/nulweld';
  const expectedCreateNpmHref = 'https://www.npmjs.com/package/create-nulweld';

  // 1. Verify root + all 12 packages/*/package.json + 2 npm/*/package.json point to GitHub,
  //    and every publishable package README links directly to its npmjs.com package page.
  const pkgDirManifests = fs
    .readdirSync(path.join(ROOT_DIR, 'packages'), { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => path.join(ROOT_DIR, 'packages', d.name, 'package.json'))
    .filter((p) => fs.existsSync(p));
  const manifestPaths = [
    path.join(ROOT_DIR, 'package.json'),
    ...pkgDirManifests,
    path.join(ROOT_DIR, 'npm', 'nulweld', 'package.json'),
    path.join(ROOT_DIR, 'npm', 'create-nulweld', 'package.json'),
  ];
  assert.equal(manifestPaths.length, 15, 'Expected root + 12 @nulweld/* + 2 npm wrapper manifests');

  const rootReadme = fs.readFileSync(path.join(ROOT_DIR, 'README.md'), 'utf8');
  const publishedNames = [];
  for (const manifestPath of manifestPaths) {
    const pkg = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    const rel = path.relative(ROOT_DIR, manifestPath);
    assert.equal(pkg.repository?.type, 'git', `${rel} must set repository.type = "git"`);
    assert.equal(pkg.repository?.url, expectedRepoUrl, `${rel} must point repository.url to GitHub`);
    assert.equal(pkg.bugs?.url, expectedBugsUrl, `${rel} must point bugs.url to GitHub Issues`);
    if (!pkg.private) {
      publishedNames.push(pkg.name);
      const expectedPkgNpmUrl = `https://www.npmjs.com/package/${pkg.name}`;
      const pkgReadmePath = path.join(path.dirname(manifestPath), 'README.md');
      assert.ok(fs.existsSync(pkgReadmePath), `Missing README.md for ${pkg.name}`);
      const pkgReadme = fs.readFileSync(pkgReadmePath, 'utf8');
      assert.ok(
        pkgReadme.includes(expectedPkgNpmUrl),
        `${path.relative(ROOT_DIR, pkgReadmePath)} must link to ${expectedPkgNpmUrl}`,
      );
      assert.ok(
        rootReadme.includes(expectedPkgNpmUrl),
        `Root README.md must link to ${expectedPkgNpmUrl}`,
      );
    }
  }
  assert.equal(publishedNames.length, 14, 'Expected 12 @nulweld/* + nulweld + create-nulweld');

  // 2. Verify SSR output renders GitHub & npm links/CTAs across Header, Hero, 12 Package Cards, CTA Banner, Docs TOC, Components, Playground, Footer, SEO JSON-LD & Quick Search
  const mirrorDir = buildCompiledDemoMirror();
  try {
    const appMod = await import(pathToFileURL(path.join(mirrorDir, 'app.mjs')).href);
    const searchMod = await import(pathToFileURL(path.join(mirrorDir, 'components/search-modal.mjs')).href);
    const pkgsMod = await import(pathToFileURL(path.join(mirrorDir, 'data/packages.mjs')).href);

    const homeDoc = await appMod
      .createDemoApp({ mode: 'memory', initialPath: '/', siteUrl: 'https://nulweld.dev', stylesHref: null })
      .renderDocument();
    assert.ok(homeDoc.head.includes(`"codeRepository":"${expectedGithubHref}"`), 'Home JSON-LD must include codeRepository');
    assert.ok(homeDoc.head.includes(`"${expectedNpmHref}"`), 'Home JSON-LD sameAs must include npm package URL');
    assert.ok(homeDoc.html.includes('nw-github-btn'), 'Header must render GitHub Star button');
    assert.ok(homeDoc.html.includes('nw-npm-btn'), 'Header must render npm link button');
    assert.match(
      homeDoc.html,
      /<span[^>]*class="nc-tooltip-host nw-npm-tooltip"[^>]*>\s*<a[^>]*class="nw-npm-btn"/,
      'Header npm NcTooltip host must forward class="nw-npm-tooltip" onto .nc-tooltip-host',
    );
    assert.ok(homeDoc.html.includes('nw-hero-github-link'), 'Hero must render Star on GitHub link');
    assert.ok(homeDoc.html.includes('nw-hero-npm-link'), 'Hero must render View on npm link');
    assert.ok(homeDoc.html.includes('nw-github-cta'), 'Closing CTA banner must render Star on GitHub CTA');
    assert.ok(homeDoc.html.includes('nw-npm-cta'), 'Closing CTA banner must render View on npm CTA');
    assert.ok(homeDoc.html.includes('nw-footer-star-btn'), 'Footer must render Star Nulweld on GitHub CTA');
    assert.ok(homeDoc.html.includes('nw-footer-npm-btn'), 'Footer must render View on npm CTA');
    assert.ok(homeDoc.html.includes(`href="${expectedGithubHref}"`), 'Home must link to public GitHub repository');
    assert.ok(homeDoc.html.includes(`href="${expectedBugsUrl}"`), 'Footer must link to GitHub Issues');
    assert.ok(homeDoc.html.includes(`href="${expectedNpmHref}"`), 'Home must link to nulweld on npm');
    assert.ok(homeDoc.html.includes(`href="${expectedCreateNpmHref}"`), 'Footer must link to create-nulweld on npm');
    for (const pkg of pkgsMod.NULWELD_PACKAGES) {
      assert.ok(
        homeDoc.html.includes(`href="https://www.npmjs.com/package/${pkg.name}"`),
        `Home package grid must link ${pkg.name} to npm`,
      );
    }
    assert.doesNotMatch(homeDoc.html, /<a\b[^>]*>\s*<button\b/i, 'Home GitHub/npm CTAs must not nest <button> inside <a>');
    assert.doesNotMatch(homeDoc.html, /<a\b[^>]*>(?:(?!<\/a>).)*<a\b/is, 'Home must never nest <a> inside <a>');

    const docsDoc = await appMod
      .createDemoApp({ mode: 'memory', initialPath: '/docs/getting-started', siteUrl: 'https://nulweld.dev', stylesHref: null })
      .renderDocument();
    assert.ok(docsDoc.html.includes('nw-toc-github-link'), 'Docs right TOC must render Star on GitHub link');
    assert.ok(docsDoc.html.includes('nw-toc-npm-link'), 'Docs right TOC must render View on npm link');
    assert.ok(docsDoc.html.includes(`href="${expectedNpmHref}"`), 'Getting Started docs TOC must link to nulweld on npm');

    const ormDocsDoc = await appMod
      .createDemoApp({ mode: 'memory', initialPath: '/docs/orm-database', siteUrl: 'https://nulweld.dev', stylesHref: null })
      .renderDocument();
    assert.ok(
      ormDocsDoc.html.includes('href="https://www.npmjs.com/package/@nulweld/orm"'),
      'ORM docs TOC must link directly to @nulweld/orm on npm',
    );

    const compsDoc = await appMod
      .createDemoApp({ mode: 'memory', initialPath: '/components', siteUrl: 'https://nulweld.dev', stylesHref: null })
      .renderDocument();
    assert.ok(
      compsDoc.html.includes('href="https://www.npmjs.com/package/@nulweld/components"'),
      'Components gallery must link directly to @nulweld/components on npm',
    );

    const archDoc = await appMod
      .createDemoApp({ mode: 'memory', initialPath: '/playground?tab=architecture', siteUrl: 'https://nulweld.dev', stylesHref: null })
      .renderDocument();
    assert.ok(archDoc.html.includes('nw-pkg-inspector-npm'), 'Playground architecture inspector must render View on npm CTA');
    assert.ok(
      archDoc.html.includes('href="https://www.npmjs.com/package/@nulweld/web"'),
      'Playground architecture inspector must link selected package to npm',
    );

    const ghMatches = searchMod.filterSearchEntries('github');
    assert.ok(
      ghMatches.some((m) => m.id === 'action-open-github' && m.to === expectedGithubHref),
      'Quick Search query "github" must return Star Nulweld on GitHub action',
    );
    const npmMatches = searchMod.filterSearchEntries('npm');
    assert.ok(
      npmMatches.some((m) => m.id === 'action-open-npm' && m.to === expectedNpmHref),
      'Quick Search query "npm" must return View Nulweld on npm action',
    );

    // L-16: Home JSON-LD softwareVersion, site header badge & Components preview match root package.json version
    const rootPkg = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'package.json'), 'utf8'));
    assert.ok(
      homeDoc.head.includes(`"softwareVersion":"${rootPkg.version}"`),
      `Home JSON-LD must advertise current softwareVersion "${rootPkg.version}"`,
    );
    assert.equal(homeDoc.head.includes('"softwareVersion":"0.1.1"'), false, 'Stale softwareVersion 0.1.1 must not appear');
    assert.ok(
      homeDoc.html.includes(`class="nw-brand-version">v${rootPkg.version}</span>`),
      `Header brand version badge must render current version "v${rootPkg.version}"`,
    );
    assert.equal(
      homeDoc.html.includes('class="nw-brand-version">v0.1</span>'),
      false,
      'Stale hardcoded v0.1 header version badge must not appear',
    );
    // L-10: Assert specific NcBadge markup from ComponentMiniPreview (not tautological via <SiteHeader />)
    const expectedNavbarPreviewBadge = `class="nc-badge nc-badge-default nc-badge-sm">v${rootPkg.version}</span>`;
    assert.equal(
      homeDoc.html.includes(expectedNavbarPreviewBadge),
      false,
      'Navbar preview NcBadge assertion must not trivially match <SiteHeader /> on Home',
    );
    assert.ok(
      compsDoc.html.includes(expectedNavbarPreviewBadge),
      `Components Navbar preview badge must render NcBadge with current version "v${rootPkg.version}"`,
    );
    assert.equal(
      compsDoc.html.includes('class="nc-badge nc-badge-default nc-badge-sm">v0.1</span>'),
      false,
      'Stale hardcoded v0.1 Components Navbar preview badge must not appear',
    );
    const messagesMod = await import(pathToFileURL(path.join(mirrorDir, 'i18n/messages.mjs')).href);
    assert.equal(messagesMod.messages.en.SITE.VERSION, `v${rootPkg.version}`);
    assert.equal(messagesMod.messages.de.SITE.VERSION, `v${rootPkg.version}`);

    // Companion to H-3: ORM multi-tenant scope guide documents fail-closed beforeInsert alongside where
    const docsMod = await import(pathToFileURL(path.join(mirrorDir, 'data/docs.mjs')).href);
    const ormArticle = docsMod.findDocBySlug('orm-database');
    const scopesSection = ormArticle?.sections.find((sec) => sec.id === 'scopes-subscribers-drivers');
    const scopeCode = scopesSection?.code?.source || '';
    assert.match(scopeCode, /\bwhere\s*:/, 'ORM tenant scope snippet must define where');
    assert.match(
      scopeCode,
      /\bbeforeInsert\s*:\s*\(\s*row\s*\)\s*=>[\s\S]*?ScopeError[\s\S]*?\{\s*\.\.\.row,\s*tenantId\s*\}/,
      'ORM tenant scope snippet must define fail-closed beforeInsert stamping tenantId',
    );

    // SEO deduplication & favicon asset checks
    const seoMod = await import(pathToFileURL(path.join(mirrorDir, 'seo.mjs')).href);
    const docsAliasDoc = await appMod
      .createDemoApp({ mode: 'memory', initialPath: '/docs', siteUrl: 'https://nulweld.dev', stylesHref: null })
      .renderDocument();
    assert.ok(
      docsAliasDoc.head.includes('rel="canonical" href="https://nulweld.dev/docs/getting-started"'),
      '/docs must canonicalize to /docs/getting-started instead of self-canonicalizing as a duplicate',
    );
    assert.ok(
      docsAliasDoc.head.includes('property="og:url" content="https://nulweld.dev/docs/getting-started"'),
      '/docs og:url must match canonical /docs/getting-started',
    );
    const sitemapRoutes = seoMod.getDemoSitemapRoutes();
    assert.equal(
      sitemapRoutes.some((r) => r.path === '/docs'),
      false,
      'getDemoSitemapRoutes() must omit duplicate /docs alias',
    );
    assert.equal(sitemapRoutes.length, 58, 'Expected 58 canonical sitemap routes');

    const indexHtmlSrc = fs.readFileSync(path.join(DEMO_DIR, 'index.html'), 'utf8');
    assert.ok(indexHtmlSrc.includes('href="/favicon.ico"'), 'apps/demo/index.html must reference /favicon.ico');
    const favBytes = fs.readFileSync(path.join(DEMO_DIR, 'favicon.ico'));
    assert.deepEqual([...favBytes.subarray(0, 6)], [0, 0, 1, 0, 2, 0], 'apps/demo/favicon.ico must be a valid 2-image ICO');
  } finally {
    fs.rmSync(mirrorDir, { recursive: true, force: true });
  }
});
