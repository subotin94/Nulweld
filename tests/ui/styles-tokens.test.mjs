import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  syncNulweldStyles,
  resolveSourceDir,
  preprocessThemeScss,
  rewriteAngularHostSelectors,
  dedupeCompoundAncestorSelectors,
  assertSafeTokenKey,
  assertSafeCssValue,
  assertPathInside,
  DEFAULT_THEME_TOKEN_OVERRIDES,
  DARK_THEME_TOKEN_OVERRIDES,
} from '../../packages/styles/sync-styles.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const STYLES_DIR = path.resolve(__dirname, '../../packages/styles');

const tokensCss = fs.readFileSync(path.join(STYLES_DIR, 'tokens.css'), 'utf8');
const baseCss = fs.readFileSync(path.join(STYLES_DIR, 'base.css'), 'utf8');
const componentsCss = fs.readFileSync(path.join(STYLES_DIR, 'components.css'), 'utf8');
const bridgeCss = fs.readFileSync(path.join(STYLES_DIR, 'bridge.css'), 'utf8');
const bundleCss = fs.readFileSync(path.join(STYLES_DIR, 'nulweld-styles.css'), 'utf8');
const manifest = JSON.parse(fs.readFileSync(path.join(STYLES_DIR, 'sync-manifest.json'), 'utf8'));

/** @param {string} css */
function extractDefinedTokens(css) {
  return new Set([...css.matchAll(/(--[a-z0-9-]+)\s*:/gi)].map((m) => m[1]));
}

/** @param {string} css */
function extractReferencedTokens(css) {
  return [...css.matchAll(/var\(\s*(--[a-z0-9-]+)/gi)].map((m) => m[1]);
}

test('styles: synced files, per-component CSS, and sync-manifest.json exist', () => {
  for (const file of [
    'tokens.css',
    'base.css',
    'components.css',
    'bridge.css',
    'nulweld-styles.css',
    'sync-manifest.json',
    'sync-styles.mjs',
    'README.md',
    'AGENTS.md',
    'package.json',
  ]) {
    const full = path.join(STYLES_DIR, file);
    assert.equal(fs.existsSync(full), true, `Expected ${file} to exist`);
    assert.ok(fs.readFileSync(full, 'utf8').length > 0, `Expected ${file} to be non-empty`);
  }

  assert.equal(manifest.sourcePackage, '@nulweld/theme');
  assert.ok(manifest.componentCount >= 25, `Expected 25+ compiled components, got ${manifest.componentCount}`);
  assert.ok(manifest.tokenCount >= 600, `Expected 600+ real tokens, got ${manifest.tokenCount}`);
  assert.deepEqual(manifest.themes, ['default', 'dark']);

  for (const entry of manifest.selectors) {
    const outFile = path.join(STYLES_DIR, entry.output);
    assert.equal(fs.existsSync(outFile), true, `Missing compiled component CSS: ${entry.output}`);
  }
  for (const src of manifest.sources) {
    assert.match(src.sha256, /^[0-9a-f]{64}$/, `Invalid SHA-256 for ${src.file}`);
    assert.ok(src.bytes > 0);
  }
});

test('styles: ZERO raw Sass/Angular directives leaked into any emitted CSS', () => {
  const files = [
    ['tokens.css', tokensCss],
    ['base.css', baseCss],
    ['components.css', componentsCss],
    ['bridge.css', bridgeCss],
    ['nulweld-styles.css', bundleCss],
    ...manifest.selectors.map((s) => [s.output, fs.readFileSync(path.join(STYLES_DIR, s.output), 'utf8')]),
  ];

  const forbiddenPatterns = [
    { name: 'rc-theme(', re: /rc-theme\s*\(/ },
    { name: '@include rc-', re: /@include\s+rc-/ },
    { name: ':host', re: /:host\b/ },
    { name: '::ng-deep', re: /::ng-deep/ },
    { name: '@layer rc.', re: /@layer\s+rc\./ },
    { name: '[rc*]', re: /\[rc[A-Z]/ },
    { name: '--rc-* / --rcb-*', re: /--rc(?:b)?-/ },
    { name: 'rc-*', re: /(?<![a-zA-Z0-9_-])rc-[a-z0-9]/ },
  ];

  for (const [name, css] of files) {
    for (const { name: patName, re } of forbiddenPatterns) {
      assert.doesNotMatch(css, re, `Forbidden "${patName}" leaked into ${name}`);
    }
  }
});

test('styles: CSS token parity — every var(--*) referenced across all CSS files is defined in tokens.css', () => {
  const defined = extractDefinedTokens(tokensCss);
  assert.equal(defined.size, manifest.tokenCount);

  const files = [
    ['tokens.css', tokensCss],
    ['base.css', baseCss],
    ['components.css', componentsCss],
    ['bridge.css', bridgeCss],
    ['nulweld-styles.css', bundleCss],
    ...manifest.selectors.map((s) => [s.output, fs.readFileSync(path.join(STYLES_DIR, s.output), 'utf8')]),
  ];

  /** @type {string[]} */
  const missing = [];
  for (const [name, content] of files) {
    for (const ref of extractReferencedTokens(content)) {
      if (!defined.has(ref)) {
        missing.push(`${name} references undefined token ${ref}`);
      }
    }
  }

  assert.deepEqual(missing, [], `Undefined CSS token references:\n${missing.join('\n')}`);
});

test('styles: preserves official Nulweld Components Fluent design tokens, cascade layers, and zero-waterfall bundle', () => {
  const defined = extractDefinedTokens(tokensCss);

  const requiredTokens = [
    '--color-primary-100',
    '--color-primary-500',
    '--color-primary-900',
    '--color-primary-default',
    '--color-success-default',
    '--color-warning-default',
    '--color-danger-default',
    '--color-info-default',
    '--color-basic-100',
    '--color-basic-1000',
    '--color-basic-1100',
    '--background-basic-color-1',
    '--background-basic-color-2',
    '--background-basic-color-3',
    '--background-basic-color-4',
    '--text-basic-color',
    '--text-hint-color',
    '--border-basic-color',
    '--border-basic-color-1',
    '--border-basic-color-2',
    '--border-basic-color-3',
    '--border-basic-color-4',
    '--border-basic-color-5',
    '--spacing-xs',
    '--spacing-sm',
    '--spacing-md',
    '--spacing-lg',
    '--spacing-xl',
    '--border-radius',
    '--shadow',
    '--shadow-sm',
    '--shadow-md',
    '--shadow-lg',
    '--focus-ring-color',
    '--focus-ring-width',
    '--focus-ring-offset',
  ];

  for (const token of requiredTokens) {
    assert.equal(defined.has(token), true, `Missing required Nulweld token: ${token}`);
  }

  assert.match(tokensCss, /--color-primary-500:\s*#0078d4/i);
  assert.match(tokensCss, /--color-success-500:\s*#107c10/i);
  assert.match(tokensCss, /--color-warning-500:\s*#ffb900/i);
  assert.match(tokensCss, /--color-danger-500:\s*#d13438/i);
  assert.match(tokensCss, /--color-info-500:\s*#00b7c3/i);

  assert.match(tokensCss, /\.nc-theme-default\s*\{[\s\S]*?color-scheme:\s*light;/);
  assert.match(tokensCss, /\.nc-theme-dark\s*\{[\s\S]*?color-scheme:\s*dark;/);

  assert.match(baseCss, /@layer\s+nc\.reset,\s*nc\.tokens,\s*nc\.base,\s*nc\.components;/);
  assert.match(bundleCss, /@layer\s+nc\.reset,\s*nc\.tokens,\s*nc\.base,\s*nc\.components;/);
  assert.doesNotMatch(bundleCss, /@import\s+/i, 'nulweld-styles.css must be zero-waterfall with no @import');

  // Verify docked sidenav stays beneath sticky navbar and desktop layout pins shell scroll cleanly
  assert.match(bridgeCss, /nc-layout\s*\{[\s\S]*?height:\s*100dvh;[\s\S]*?overflow:\s*hidden;/);
  assert.match(bridgeCss, /\.nc-layout-body\s+\.nc-sidenav\.nc-sidenav-mode-side\s*\{\s*z-index:\s*10;\s*\}/);

  // Verify bridge.css & package.json overlay, navbar, tooltip, toast, badge, and mobile fixes
  assert.match(bridgeCss, /\.nc-card\s*\{\s*overflow:\s*visible;\s*\}/);
  assert.match(bridgeCss, /\.nc-navbar\.nc-navbar-color-primary\s+\[ncButton\]\.nc-button-ghost\s*\{/);
  assert.doesNotMatch(bridgeCss, /\.nc-tooltip-overlay\s*\{[^}]*white-space:\s*nowrap/);
  assert.match(bridgeCss, /\.nc-tooltip-overlay\s*\{[^}]*max-width:\s*var\(--tooltip-max-width\)/);
  assert.match(bridgeCss, /nc-toast-container\.nc-toast-container-top-center\s*\{/);
  assert.match(bridgeCss, /nc-toast-container\.nc-toast-container-bottom-center\s*\{/);
  assert.match(bridgeCss, /\.nc-theme-dark\s+\.nc-badge-outline\.nc-badge-warning\s*\{/);
  assert.match(bridgeCss, /\.nc-layout-body\s+\.nc-sidenav\.nc-sidenav-mode-side:not\(\.nc-sidenav-open\)\s*\{/);
  assert.doesNotMatch(bridgeCss, /\.nc-toggle-input-sr/);

  // Verify dark-theme button contrast overrides (WCAG AA >= 4.5:1 token-only)
  assert.match(
    bridgeCss,
    /\.nc-theme-dark\s+\[ncButton\]\.nc-button-primary[\s\S]*?--ncb-text-on:\s*var\(--color-basic-1100\);/,
  );
  assert.match(
    bridgeCss,
    /\.nc-theme-dark\s+\[ncButton\]\.nc-button-ghost\.nc-button-primary:hover:not\(:disabled\):not\(\[aria-disabled='true'\]\):not\(:active\)/,
  );
  assert.match(
    bridgeCss,
    /\.nc-theme-dark\s+\[ncButton\]\.nc-button-secondary\s*\{[\s\S]*?--ncb-color:\s*var\(--color-basic-700\);/,
  );

  // Verify Phase 2 bridge rules for NcAutocomplete, NcDatepicker, NcTree, and NcVirtualScroll
  assert.match(bridgeCss, /\.nc-autocomplete\.nc-autocomplete-loading\s+input\.nc-input\s*\{\s*padding-left:\s*2rem;\s*\}/);
  assert.match(bridgeCss, /\.nc-datepicker-overlay-panel\s*\{[\s\S]*?position:\s*absolute;/);
  assert.match(bridgeCss, /\.nc-datepicker-overlay-panel\.nc-overlay-fixed/);
  assert.match(bridgeCss, /\.nc-datepicker-trigger:focus-within/);
  assert.match(bridgeCss, /:has\(\.nc-datepicker-trigger-input:focus-visible\)/);
  assert.match(bridgeCss, /\.nc-tree-node:focus-visible\s*>\s*\.nc-tree-node-row/);
  assert.match(bridgeCss, /\.nc-virtual-scroll-spacer\s*\{\s*position:\s*relative;\s*width:\s*100%;\s*\}/);
  assert.match(bridgeCss, /\.nc-virtual-scroll-content\s*\{[\s\S]*?position:\s*absolute;/);

  const datepickerCss = fs.readFileSync(path.join(STYLES_DIR, 'components', 'nc-datepicker.css'), 'utf8');
  assert.doesNotMatch(
    datepickerCss,
    /\.nc-datepicker-success\s+\.nc-datepicker-success/,
    'nc-datepicker.css must not contain doubled .nc-datepicker-success selectors',
  );
  assert.match(datepickerCss, /\.nc-datepicker-open\.nc-datepicker-success\s+\.nc-datepicker-trigger/);

  const stylesPkg = JSON.parse(fs.readFileSync(path.join(STYLES_DIR, 'package.json'), 'utf8'));
  assert.equal(stylesPkg.exports['./components/*'], './components/*');
  assert.equal(stylesPkg.exports['./README.md'], './README.md');
  assert.ok(stylesPkg.files.includes('README.md'));

  for (const selector of [
    '.nc-field',
    '.nc-field-label',
    '.nc-field-hint',
    '.nc-field-error',
    '[ncButton]',
    '.nc-card',
    'input.nc-input',
    'nc-select',
    '.nc-badge',
    '.nc-alert',
    '.nc-chip',
    '.nc-toggle',
    '.nc-checkbox',
    '.nc-radio-group',
    '.nc-slider',
    '.nc-spinner',
    '.nc-progress-bar',
    '.nc-tabs',
    '.nc-accordion',
    '.nc-table',
    '.nc-paginator',
    '.nc-dialog',
    'dialog.nc-dialog-native::backdrop',
    '.nc-toast-container',
    '.nc-tooltip-bubble',
    '.nc-menu-trigger-btn',
    '.nc-menu-panel',
    '.nc-autocomplete',
    '.nc-datepicker',
    '.nc-file-upload',
    '.nc-infinite-scroll',
    '.nc-tree',
    '.nc-virtual-scroll-viewport',
    '.nc-drawer-native',
    '.nc-breadcrumb-list',
    '.nc-popover-panel',
    '.nc-skeleton-block',
    '.nc-avatar',
    '.nc-avatar-group',
    '.nc-stepper-list',
    '.nc-divider',
    '.nc-empty-state',
  ]) {
    assert.ok(bundleCss.includes(selector), `Expected nulweld-styles.css to include ${selector}`);
  }
});

test('styles: synthetic-fixture unit tests for syncNulweldStyles, :host(), rc-except-theme, and NULWELD_THEME_DIR', () => {
  // 1. Unit tests for preprocessThemeScss / rewriteAngularHostSelectors / dedupeCompoundAncestorSelectors
  const exceptOut = preprocessThemeScss(
    `@include rc-except-theme('dark') { .foo { color: red; } }`,
    'rc-demo',
  );
  assert.match(exceptOut, /:root:not\(\.rc-theme-dark\)\s*\{/);

  const balancedHost = rewriteAngularHostSelectors(
    `:host(:not(.disabled)) { opacity: 1; }\n:host(.a, .b) .child { color: red; }\n:host-context(.dark, .hc) .inner { color: #fff; }`,
    'rc-widget',
  );
  assert.ok(balancedHost.includes('rc-widget:not(.disabled) { opacity: 1; }'));
  assert.ok(balancedHost.includes('rc-widget.a .child, rc-widget.b .child { color: red; }'));
  assert.ok(balancedHost.includes('.dark rc-widget .inner, .hc rc-widget .inner { color: #fff; }'));

  const multiHost = rewriteAngularHostSelectors(
    `:host:hover .label { color: blue; }`,
    'button[rcButton], a[rcButton]',
  );
  assert.equal(multiHost, 'button[rcButton]:hover .label, a[rcButton]:hover .label { color: blue; }');

  const deduped = dedupeCompoundAncestorSelectors(
    '.rc-datepicker-open.rc-datepicker-success .rc-datepicker-success .rc-datepicker-trigger { box-shadow: none; }',
  );
  assert.equal(
    deduped,
    '.rc-datepicker-open.rc-datepicker-success .rc-datepicker-trigger { box-shadow: none; }',
  );

  // 2. End-to-end synthetic fixture sync (always runs in standalone clones & CI)
  const tmpFixture = fs.mkdtempSync(path.join(os.tmpdir(), 'nulweld-styles-fixture-'));
  const tmpOut = fs.mkdtempSync(path.join(os.tmpdir(), 'nulweld-styles-out-'));
  const prevEnv = process.env.NULWELD_THEME_DIR;
  try {
    const libRoot = path.join(tmpFixture, 'src', 'lib');
    fs.mkdirSync(path.join(libRoot, 'styles', 'theming'), { recursive: true });
    fs.mkdirSync(path.join(libRoot, 'styles', 'themes'), { recursive: true });
    fs.mkdirSync(path.join(libRoot, 'widget'), { recursive: true });

    fs.writeFileSync(
      path.join(tmpFixture, 'package.json'),
      JSON.stringify({ name: '@nulweld/theme', version: '0.0.1-fixture' }),
    );
    fs.writeFileSync(
      path.join(tmpFixture, 'src', 'index.ts'),
      `export * from './lib/widget/rc-widget';\n`,
    );

    // Populate minimal mapping containing all tokens referenced by bridge.css + fixture widget
    const bridgeRefs = [...new Set([...bridgeCss.matchAll(/var\(\s*--([a-zA-Z0-9_-]+)/g)].map((m) => m[1]))];
    const mappingLines = [
      '  widget-color: #111111,',
      ...bridgeRefs.map((tok) => `  ${tok}: #222222,`),
    ];
    fs.writeFileSync(
      path.join(libRoot, 'styles', 'theming', '_mapping.scss'),
      `$rc-mapping: (\n${mappingLines.join('\n')}\n);\n`,
    );
    fs.writeFileSync(
      path.join(libRoot, 'styles', '_themes.scss'),
      `@use 'themes/default';\n@use 'themes/dark';\n`,
    );
    fs.writeFileSync(
      path.join(libRoot, 'styles', 'themes', '_default.scss'),
      `$theme: (\n  _color-scheme: light,\n  widget-color: #123456,\n);\n@include rc-register-theme($theme, default, null);\n`,
    );
    fs.writeFileSync(
      path.join(libRoot, 'styles', 'themes', '_dark.scss'),
      `$theme: (\n  _color-scheme: dark,\n  widget-color: #abcdef,\n);\n@include rc-register-theme($theme, dark, default);\n`,
    );
    fs.writeFileSync(
      path.join(libRoot, 'styles', '_globals.scss'),
      `body { color: rc-theme('text-basic-color'); }\n`,
    );
    fs.writeFileSync(
      path.join(libRoot, 'widget', 'rc-widget.ts'),
      `@Component({ selector: 'rc-widget' })\nexport class RcWidgetComponent {}\n`,
    );
    fs.writeFileSync(
      path.join(libRoot, 'widget', 'rc-widget.scss'),
      `@include rc-install-component() {\n` +
        `  :host(:not(.disabled)) { color: rc-theme('widget-color'); }\n` +
        `  :host(.a, .b) .slot { display: flex; }\n` +
        `  @include rc-except-theme('dark') { .light-only { opacity: 1; } }\n` +
        `  .rc-widget-ok .rc-widget-trigger {\n` +
        `    .rc-widget-open.rc-widget-ok & { outline: none; }\n` +
        `  }\n` +
        `}\n`,
    );

    // Resolve via NULWELD_THEME_DIR env var
    process.env.NULWELD_THEME_DIR = tmpFixture;
    assert.equal(resolveSourceDir(), path.resolve(tmpFixture));

    const synthManifest = syncNulweldStyles({ outDir: tmpOut });
    assert.equal(synthManifest.sourceVersion, '0.0.1-fixture');
    assert.equal(synthManifest.componentCount, 1);
    const widgetCss = fs.readFileSync(path.join(tmpOut, 'components', 'nc-widget.css'), 'utf8');
    assert.ok(widgetCss.includes('nc-widget:not(.disabled)'));
    assert.ok(widgetCss.includes('nc-widget.a .slot, nc-widget.b .slot'));
    assert.ok(widgetCss.includes(':root:not(.nc-theme-dark) .light-only'));
    assert.ok(widgetCss.includes('.nc-widget-open.nc-widget-ok .nc-widget-trigger'));
    assert.ok(!widgetCss.includes('.nc-widget-ok .nc-widget-ok'));

    // Invalid path throws clear actionable error mentioning --from and NULWELD_THEME_DIR
    assert.throws(
      () => syncNulweldStyles({ fromDir: path.join(tmpFixture, 'nonexistent'), outDir: tmpOut }),
      /NULWELD_THEME_DIR|--from/,
    );
  } finally {
    if (prevEnv === undefined) delete process.env.NULWELD_THEME_DIR;
    else process.env.NULWELD_THEME_DIR = prevEnv;
    fs.rmSync(tmpFixture, { recursive: true, force: true });
    fs.rmSync(tmpOut, { recursive: true, force: true });
  }
});

test('styles: syncNulweldStyles() reproduces byte-identical deterministic output when NULWELD_THEME_DIR is set', () => {
  const realSource = process.env.NULWELD_THEME_DIR;
  if (!realSource || !fs.existsSync(realSource)) {
    return;
  }
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nulweld-styles-sync-'));
  try {
    const freshManifest = syncNulweldStyles({ fromDir: realSource, outDir: tmpDir });
    assert.deepEqual(freshManifest, manifest, 'sync-manifest.json must be deterministic and up to date');
    assert.equal(
      fs.readFileSync(path.join(tmpDir, 'nulweld-styles.css'), 'utf8'),
      bundleCss,
      'nulweld-styles.css must match fresh syncNulweldStyles() output byte-for-byte',
    );
    assert.equal(
      fs.readFileSync(path.join(tmpDir, 'tokens.css'), 'utf8'),
      tokensCss,
      'tokens.css must match fresh syncNulweldStyles() output byte-for-byte',
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('styles: sync-styles rejects path traversal, CSS selector injection, buffers writes until verified, and prunes stale files', () => {
  // 1. Selector injection rejected in rc-for-theme / rc-except-theme
  assert.throws(
    () => preprocessThemeScss(`@include rc-for-theme('dark} body { color: red') { .a { color: blue; } }`, 'rc-x'),
    /Invalid theme name/i,
  );
  assert.throws(
    () => preprocessThemeScss(`@include rc-except-theme('dark) { .bad') { .a { color: blue; } }`, 'rc-x'),
    /Invalid theme name/i,
  );

  // 2. Trailing whitespace handling in rewriteAngularHostSelectors (linear trimEnd)
  const wsOut = rewriteAngularHostSelectors(`:host(.a, .b)${' '.repeat(200)}{ color: red; }`, 'rc-x');
  assert.equal(wsOut, `rc-x.a, rc-x.b${' '.repeat(200)}{ color: red; }`);

  const bridgeRefs = [...new Set([...bridgeCss.matchAll(/var\(\s*--([a-zA-Z0-9_-]+)/g)].map((m) => m[1]))];
  const makeBaseFixture = () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nulweld-styles-sec-'));
    const libRoot = path.join(dir, 'src', 'lib');
    fs.mkdirSync(path.join(libRoot, 'styles', 'theming'), { recursive: true });
    fs.mkdirSync(path.join(libRoot, 'styles', 'themes'), { recursive: true });
    fs.mkdirSync(path.join(libRoot, 'widget'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: '@nulweld/theme', version: '0.0.1' }));
    fs.writeFileSync(path.join(dir, 'src', 'index.ts'), `export * from './lib/widget/rc-widget';\n`);
    fs.writeFileSync(
      path.join(libRoot, 'styles', 'theming', '_mapping.scss'),
      `$rc-mapping: (\n  widget-color: #111111,\n${bridgeRefs.map((tok) => `  ${tok}: #222222,`).join('\n')}\n);\n`,
    );
    fs.writeFileSync(path.join(libRoot, 'styles', '_themes.scss'), `@use 'themes/default';\n`);
    fs.writeFileSync(
      path.join(libRoot, 'styles', 'themes', '_default.scss'),
      `$theme: (\n  _color-scheme: light,\n  widget-color: #123456,\n);\n@include rc-register-theme($theme, default, null);\n`,
    );
    fs.writeFileSync(path.join(libRoot, 'styles', '_globals.scss'), `body { color: rc-theme('text-basic-color'); }\n`);
    fs.writeFileSync(path.join(libRoot, 'widget', 'rc-widget.ts'), `@Component({ selector: 'rc-widget' })\nexport class RcWidget {}\n`);
    fs.writeFileSync(path.join(libRoot, 'widget', 'rc-widget.scss'), `.rc-widget { color: rc-theme('widget-color'); }\n`);
    return { dir, libRoot };
  };

  // 3. Theme stem path traversal rejected
  {
    const { dir, libRoot } = makeBaseFixture();
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nulweld-styles-sec-out-'));
    try {
      fs.writeFileSync(path.join(libRoot, 'styles', '_themes.scss'), `@use 'themes/../../evil';\n`);
      assert.throws(() => syncNulweldStyles({ fromDir: dir, outDir }), /Invalid theme stem|Path traversal/i);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(outDir, { recursive: true, force: true });
    }
  }

  // 4. Component folder & tsStem path traversal rejected
  for (const badExport of [
    `export * from './lib/../escape/rc-escape';\n`,
    `export * from './lib/widget/../../secret';\n`,
    `export * from './lib/widget/sub\\\\evil';\n`,
    `export * from './lib/widget//abs';\n`,
  ]) {
    const { dir } = makeBaseFixture();
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nulweld-styles-sec-out-'));
    try {
      fs.writeFileSync(path.join(dir, 'src', 'index.ts'), badExport);
      assert.throws(
        () => syncNulweldStyles({ fromDir: dir, outDir }),
        /Invalid component|Path traversal/i,
        `Expected rejection for: ${badExport.trim()}`,
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(outDir, { recursive: true, force: true });
    }
  }

  // 5. Buffered atomic writes: failing Step 7 verification leaves outDir completely untouched,
  //    and subsequent valid sync prunes stale components/rc-*.css files
  {
    const { dir, libRoot } = makeBaseFixture();
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nulweld-styles-atomic-'));
    try {
      const compOut = path.join(outDir, 'components');
      fs.mkdirSync(compOut, { recursive: true });
      fs.writeFileSync(path.join(compOut, 'rc-stale.css'), '/* stale */\n');
      fs.writeFileSync(path.join(compOut, 'README.txt'), 'keep me\n');

      // Reference an undefined token so Step 7 fails
      fs.writeFileSync(path.join(libRoot, 'widget', 'rc-widget.scss'), `.rc-widget { color: var(--undefined-boom-token); }\n`);
      assert.throws(() => syncNulweldStyles({ fromDir: dir, outDir }), /undefined CSS variables/i);
      assert.equal(fs.existsSync(path.join(compOut, 'nc-widget.css')), false, 'must not write component CSS before verification passes');
      assert.equal(fs.existsSync(path.join(compOut, 'rc-stale.css')), true, 'must not prune stale files when verification fails');

      // Fix token and re-run -> writes nc-widget.css and prunes rc-stale.css while keeping non-nc/rc files
      fs.writeFileSync(path.join(libRoot, 'widget', 'rc-widget.scss'), `.rc-widget { color: rc-theme('widget-color'); }\n`);
      syncNulweldStyles({ fromDir: dir, outDir });
      assert.equal(fs.existsSync(path.join(compOut, 'nc-widget.css')), true);
      assert.equal(fs.existsSync(path.join(compOut, 'rc-stale.css')), false, 'stale rc-*.css must be pruned');
      assert.equal(fs.existsSync(path.join(compOut, 'README.txt')), true, 'non-nc/rc-*.css files must not be deleted');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(outDir, { recursive: true, force: true });
    }
  }
});

test('styles: H-6/M-20/L-7/L-8 regressions — NcDrawer fixed dialog widths, NcLayout embedded rules, single @layer header, and selector allowlist', () => {
  // H-6: NcDrawer left/right sm/md/lg widths must be on the fixed <dialog> element (never cyclic min(100%, ...) on .nc-drawer-panel)
  for (const [label, css] of [
    ['bridge.css', bridgeCss],
    ['nulweld-styles.css', bundleCss],
  ]) {
    assert.match(
      css,
      /dialog\.nc-drawer-native\.nc-drawer-right\.nc-drawer-sm,\s*dialog\.nc-drawer-native\.nc-drawer-left\.nc-drawer-sm\s*\{\s*width:\s*min\(100%,\s*20rem\);\s*\}/,
      `${label}: sm left/right drawer width must be on dialog.nc-drawer-native`,
    );
    assert.match(
      css,
      /dialog\.nc-drawer-native\.nc-drawer-right\.nc-drawer-md,\s*dialog\.nc-drawer-native\.nc-drawer-left\.nc-drawer-md\s*\{\s*width:\s*min\(100%,\s*28rem\);\s*\}/,
      `${label}: md left/right drawer width must be on dialog.nc-drawer-native`,
    );
    assert.match(
      css,
      /dialog\.nc-drawer-native\.nc-drawer-right\.nc-drawer-lg,\s*dialog\.nc-drawer-native\.nc-drawer-left\.nc-drawer-lg\s*\{\s*width:\s*min\(100%,\s*40rem\);\s*\}/,
      `${label}: lg left/right drawer width must be on dialog.nc-drawer-native`,
    );
    assert.doesNotMatch(
      css,
      /dialog\.nc-drawer-(?:right|left)\.nc-drawer-(?:sm|md|lg)\s+\.nc-drawer-panel\s*\{[^}]*width:\s*min\(100%/,
      `${label}: must not place cyclic min(100%, ...) width on .nc-drawer-panel`,
    );
    assert.match(
      css,
      /\.nc-drawer-panel\s*\{[\s\S]*?width:\s*100%;/,
      `${label}: .nc-drawer-panel must fill 100% of dialog`,
    );

    // M-20: NcLayout embedded rule + mobile @media guard
    assert.match(
      css,
      /nc-layout\.nc-layout-embedded\s*\{\s*height:\s*100%;\s*min-height:\s*0;\s*\}/,
      `${label}: must define nc-layout.nc-layout-embedded { height: 100%; min-height: 0; }`,
    );
    assert.match(
      css,
      /@media\s*\(max-width:\s*768px\)\s*\{\s*nc-layout:not\(\.nc-layout-embedded\)\s*\{[\s\S]*?min-height:\s*100dvh;/,
      `${label}: mobile 100dvh rule must not apply to .nc-layout-embedded`,
    );
  }

  // L-7: nulweld-styles.css must contain exactly ONE @layer nc.reset, ... declaration
  const layerHeaders = bundleCss.match(/^@layer\s+nc\.reset,\s*nc\.tokens,\s*nc\.base,\s*nc\.components;/gm) || [];
  assert.equal(
    layerHeaders.length,
    1,
    `Expected exactly 1 @layer declaration header in nulweld-styles.css, found ${layerHeaders.length}`,
  );

  // L-8: Malicious component selectors must be rejected in rewriteAngularHostSelectors and syncNulweldStyles
  for (const badSelector of [
    'rc-widget } body { display:none',
    'rc-widget; color: red',
    'rc-widget */ body { color: red } /*',
    'rc-widget\nbody',
    'rc-widget\rbody',
    'rc-widget$&',
  ]) {
    assert.throws(
      () => rewriteAngularHostSelectors(':host { color: red; }', badSelector),
      /Invalid (?:host|component) selector/i,
      `Expected rewriteAngularHostSelectors to reject "${badSelector}"`,
    );
  }

  // End-to-end fixture test for L-8 (.ts and ai-index/components.md selector injection rejected)
  const bridgeRefs = [...new Set([...bridgeCss.matchAll(/var\(\s*--([a-zA-Z0-9_-]+)/g)].map((m) => m[1]))];
  const makeSelectorInjectionFixture = (sourceMode) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nulweld-styles-sel-'));
    const libRoot = path.join(dir, 'src', 'lib');
    fs.mkdirSync(path.join(libRoot, 'styles', 'theming'), { recursive: true });
    fs.mkdirSync(path.join(libRoot, 'styles', 'themes'), { recursive: true });
    fs.mkdirSync(path.join(libRoot, 'widget'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: '@nulweld/theme', version: '0.0.1' }));
    fs.writeFileSync(
      path.join(libRoot, 'styles', 'theming', '_mapping.scss'),
      `$rc-mapping: (\n  widget-color: #111111,\n${bridgeRefs.map((tok) => `  ${tok}: #222222,`).join('\n')}\n);\n`,
    );
    fs.writeFileSync(path.join(libRoot, 'styles', '_themes.scss'), `@use 'themes/default';\n`);
    fs.writeFileSync(
      path.join(libRoot, 'styles', 'themes', '_default.scss'),
      `$theme: (\n  _color-scheme: light,\n  widget-color: #123456,\n);\n@include rc-register-theme($theme, default, null);\n`,
    );
    fs.writeFileSync(path.join(libRoot, 'styles', '_globals.scss'), `body { color: rc-theme('text-basic-color'); }\n`);
    fs.writeFileSync(path.join(libRoot, 'widget', 'rc-widget.scss'), `:host { color: rc-theme('widget-color'); }\n`);
    if (sourceMode === 'ts') {
      fs.writeFileSync(path.join(dir, 'src', 'index.ts'), `export * from './lib/widget/rc-widget';\n`);
      fs.writeFileSync(
        path.join(libRoot, 'widget', 'rc-widget.ts'),
        `@Component({ selector: 'rc-widget */ } body { color: red } /*' })\nexport class RcWidget {}\n`,
      );
    } else {
      fs.mkdirSync(path.join(dir, 'ai-index'), { recursive: true });
      fs.writeFileSync(
        path.join(dir, 'ai-index', 'components.md'),
        `**Selector:** \`rc-widget; body { color: red }\`\n**File:** \`src/lib/widget/rc-widget.ts\`\n`,
      );
    }
    return dir;
  };

  for (const mode of ['ts', 'md']) {
    const dir = makeSelectorInjectionFixture(mode);
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nulweld-styles-sel-out-'));
    try {
      assert.throws(
        () => syncNulweldStyles({ fromDir: dir, outDir }),
        /Invalid (?:host|component) selector/i,
        `syncNulweldStyles must reject injected selector from ${mode}`,
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(outDir, { recursive: true, force: true });
    }
  }
});

test('styles: M-25 regression — syncNulweldStyles() reproducibly applies DEFAULT_THEME_TOKEN_OVERRIDES to tokens.css and nulweld-styles.css', () => {
  assert.deepEqual(Object.keys(DEFAULT_THEME_TOKEN_OVERRIDES).sort(), [
    'font-family-mono',
    'font-family-primary',
    'font-family-secondary',
    'text-hint-color',
  ]);

  const tmpFixture = fs.mkdtempSync(path.join(os.tmpdir(), 'nulweld-styles-m25-'));
  const tmpOut = fs.mkdtempSync(path.join(os.tmpdir(), 'nulweld-styles-m25-out-'));
  try {
    const libRoot = path.join(tmpFixture, 'src', 'lib');
    fs.mkdirSync(path.join(libRoot, 'styles', 'theming'), { recursive: true });
    fs.mkdirSync(path.join(libRoot, 'styles', 'themes'), { recursive: true });
    fs.mkdirSync(path.join(libRoot, 'widget'), { recursive: true });

    fs.writeFileSync(
      path.join(tmpFixture, 'package.json'),
      JSON.stringify({ name: '@nulweld/theme', version: '0.0.1-m25' }),
    );
    fs.writeFileSync(path.join(tmpFixture, 'src', 'index.ts'), `export * from './lib/widget/rc-widget';\n`);

    const bridgeRefs = [...new Set([...bridgeCss.matchAll(/var\(\s*--([a-zA-Z0-9_-]+)/g)].map((m) => m[1]))];
    const baseTokens = new Set([
      ...bridgeRefs,
      'widget-color',
      'color-basic-500',
      'color-basic-600',
      'color-basic-700',
      'text-hint-color',
      'font-family-primary',
      'font-family-secondary',
      'font-family-mono',
    ]);
    fs.writeFileSync(
      path.join(libRoot, 'styles', 'theming', '_mapping.scss'),
      `$rc-mapping: (\n${[...baseTokens].map((tok) => `  ${tok}: #222222,`).join('\n')}\n);\n`,
    );
    fs.writeFileSync(
      path.join(libRoot, 'styles', '_themes.scss'),
      `@use 'themes/default';\n@use 'themes/dark';\n`,
    );
    // Upstream _default.scss carries legacy values that DEFAULT_THEME_TOKEN_OVERRIDES must replace
    fs.writeFileSync(
      path.join(libRoot, 'styles', 'themes', '_default.scss'),
      `$theme: (\n` +
        `  _color-scheme: light,\n` +
        `  color-basic-500: #d2d0ce,\n` +
        `  color-basic-600: #a19f9d,\n` +
        `  color-basic-700: #605e5c,\n` +
        `  text-hint-color: color-basic-600,\n` +
        `  font-family-primary: 'Segoe UI', -apple-system, sans-serif,\n` +
        `  font-family-secondary: 'Segoe UI', -apple-system, sans-serif,\n` +
        `  font-family-mono: 'Cascadia Code', monospace,\n` +
        `  widget-color: #123456,\n` +
        `);\n@include rc-register-theme($theme, default, null);\n`,
    );
    fs.writeFileSync(
      path.join(libRoot, 'styles', 'themes', '_dark.scss'),
      `$theme: (\n` +
        `  _color-scheme: dark,\n` +
        `  text-hint-color: color-basic-500,\n` +
        `  widget-color: #abcdef,\n` +
        `);\n@include rc-register-theme($theme, dark, default);\n`,
    );
    fs.writeFileSync(path.join(libRoot, 'styles', '_globals.scss'), `body { color: rc-theme('text-basic-color'); }\n`);
    fs.writeFileSync(
      path.join(libRoot, 'widget', 'rc-widget.ts'),
      `@Component({ selector: 'rc-widget' })\nexport class RcWidget {}\n`,
    );
    fs.writeFileSync(
      path.join(libRoot, 'widget', 'rc-widget.scss'),
      `.rc-widget { color: rc-theme('widget-color'); }\n`,
    );

    syncNulweldStyles({ fromDir: tmpFixture, outDir: tmpOut });
    const emittedTokens = fs.readFileSync(path.join(tmpOut, 'tokens.css'), 'utf8');
    const emittedBundle = fs.readFileSync(path.join(tmpOut, 'nulweld-styles.css'), 'utf8');

    const expectedLines = [
      '    --text-hint-color: var(--color-basic-700);',
      "    --font-family-primary: 'Segoe UI Variable', 'Segoe UI', ui-sans-serif, -apple-system, BlinkMacSystemFont, 'Inter', 'Roboto', 'Helvetica Neue', sans-serif;",
      "    --font-family-secondary: 'Segoe UI Variable', 'Segoe UI', ui-sans-serif, -apple-system, BlinkMacSystemFont, 'Inter', 'Roboto', 'Helvetica Neue', sans-serif;",
      "    --font-family-mono: 'JetBrains Mono', 'Cascadia Code', 'Fira Code', ui-monospace, 'SFMono-Regular', 'Consolas', monospace;",
    ];

    for (const line of expectedLines) {
      assert.ok(emittedTokens.includes(line), `Emitted tokens.css missing override line: ${line}`);
      assert.ok(emittedBundle.includes(line), `Emitted nulweld-styles.css missing override line: ${line}`);
      assert.ok(tokensCss.includes(line), `Committed tokens.css must match override line: ${line}`);
      assert.ok(bundleCss.includes(line), `Committed nulweld-styles.css must match override line: ${line}`);
    }

    assert.equal(emittedTokens.includes('--text-hint-color: var(--color-basic-600);'), false);
    const darkBlock = emittedTokens.slice(emittedTokens.indexOf('.nc-theme-dark {'));
    assert.ok(darkBlock.includes('--text-hint-color: var(--color-basic-500);'));
    assert.equal(darkBlock.includes('--font-family-primary:'), false, 'Dark theme must inherit font-family-primary without re-emitting');
  } finally {
    fs.rmSync(tmpFixture, { recursive: true, force: true });
    fs.rmSync(tmpOut, { recursive: true, force: true });
  }
});

test('styles: H-1/L-8 regressions — transformed overlay animations use backwards (not both/forwards), skeleton shimmer uses 200% 100%, and bridge/bundle stay synced', () => {
  const transformedOverlaySelectors = [
    String.raw`\.nc-dialog`,
    String.raw`dialog\.nc-drawer-right\s+\.nc-drawer-panel`,
    String.raw`dialog\.nc-drawer-left\s+\.nc-drawer-panel`,
    String.raw`dialog\.nc-drawer-top\s+\.nc-drawer-panel`,
    String.raw`dialog\.nc-drawer-bottom\s+\.nc-drawer-panel`,
    String.raw`\.nc-popover-panel`,
    String.raw`\.nc-menu-panel,\s*\.nc-select-overlay-panel,\s*\.nc-datepicker-overlay-panel`,
    String.raw`\.nc-tooltip-bubble`,
    String.raw`\.nc-toast-wrapper`,
  ];

  for (const [label, css] of [
    ['bridge.css', bridgeCss],
    ['nulweld-styles.css', bundleCss],
  ]) {
    // Extract the enhanced motion @media (prefers-reduced-motion: no-preference) block from bridge section
    const motionIdx = css.indexOf('/* ── Enhanced Component Motion & Shimmer');
    assert.ok(motionIdx !== -1, `${label}: expected Enhanced Component Motion section`);
    const motionSection = css.slice(motionIdx);

    for (const sel of transformedOverlaySelectors) {
      const ruleRe = new RegExp(`${sel}\\s*\\{([^}]*)\\}`);
      const m = motionSection.match(ruleRe);
      assert.ok(m, `${label}: expected motion rule for ${sel}`);
      assert.match(
        m[1],
        /animation:[^;]*\bbackwards\s*;/,
        `${label}: ${sel} must use animation-fill-mode: backwards so finished transforms do not trap position:fixed descendants`,
      );
      assert.doesNotMatch(
        m[1],
        /animation:[^;]*\b(?:both|forwards)\b/,
        `${label}: ${sel} must NOT use both/forwards fill-mode`,
      );
    }

    // L-8: .nc-skeleton-animated background-size must be 200% 100% for seamless 100% -> -100% loop
    const skelMatch = motionSection.match(/\.nc-skeleton-animated\s*\{([^}]*)\}/);
    assert.ok(skelMatch, `${label}: expected .nc-skeleton-animated rule`);
    assert.match(
      skelMatch[1],
      /background-size:\s*200%\s+100%\s*;/,
      `${label}: .nc-skeleton-animated must use background-size: 200% 100%`,
    );
    assert.doesNotMatch(
      skelMatch[1],
      /background-size:\s*240%\s+100%/,
      `${label}: .nc-skeleton-animated must not use snapping 240% 100% background-size`,
    );
  }

  // Verify sync-styles.mjs generates byte-identical bridge.css and nulweld-styles.css tail
  const tmpFixture = fs.mkdtempSync(path.join(os.tmpdir(), 'nulweld-styles-h1-'));
  const tmpOut = fs.mkdtempSync(path.join(os.tmpdir(), 'nulweld-styles-h1-out-'));
  try {
    const libRoot = path.join(tmpFixture, 'src', 'lib');
    fs.mkdirSync(path.join(libRoot, 'styles', 'theming'), { recursive: true });
    fs.mkdirSync(path.join(libRoot, 'styles', 'themes'), { recursive: true });
    fs.mkdirSync(path.join(libRoot, 'widget'), { recursive: true });
    fs.writeFileSync(path.join(tmpFixture, 'package.json'), JSON.stringify({ name: '@nulweld/theme', version: '0.0.1' }));
    fs.writeFileSync(path.join(tmpFixture, 'src', 'index.ts'), `export * from './lib/widget/rc-widget';\n`);
    const bridgeRefs = [...new Set([...bridgeCss.matchAll(/var\(\s*--([a-zA-Z0-9_-]+)/g)].map((m) => m[1]))];
    fs.writeFileSync(
      path.join(libRoot, 'styles', 'theming', '_mapping.scss'),
      `$rc-mapping: (\n  widget-color: #111111,\n${bridgeRefs.map((tok) => `  ${tok}: #222222,`).join('\n')}\n);\n`,
    );
    fs.writeFileSync(path.join(libRoot, 'styles', '_themes.scss'), `@use 'themes/default';\n`);
    fs.writeFileSync(
      path.join(libRoot, 'styles', 'themes', '_default.scss'),
      `$theme: (\n  _color-scheme: light,\n  widget-color: #123456,\n);\n@include rc-register-theme($theme, default, null);\n`,
    );
    fs.writeFileSync(path.join(libRoot, 'styles', '_globals.scss'), `body { color: rc-theme('text-basic-color'); }\n`);
    fs.writeFileSync(path.join(libRoot, 'widget', 'rc-widget.ts'), `@Component({ selector: 'rc-widget' })\nexport class RcWidget {}\n`);
    fs.writeFileSync(path.join(libRoot, 'widget', 'rc-widget.scss'), `.rc-widget { color: rc-theme('widget-color'); }\n`);

    syncNulweldStyles({ fromDir: tmpFixture, outDir: tmpOut });
    const generatedBridge = fs.readFileSync(path.join(tmpOut, 'bridge.css'), 'utf8');
    assert.equal(bridgeCss, generatedBridge, 'Committed packages/styles/bridge.css must match sync-styles.mjs output byte-for-byte');

    const strippedBridge = generatedBridge.replace(
      /^@layer\s+(?:rc|nc)\.reset,\s*(?:rc|nc)\.tokens,\s*(?:rc|nc)\.base,\s*(?:rc|nc)\.components;\r?\n*/m,
      '',
    );
    assert.ok(
      bundleCss.endsWith(strippedBridge),
      'Committed packages/styles/nulweld-styles.css must end with the exact synced bridge.css payload',
    );
  } finally {
    fs.rmSync(tmpFixture, { recursive: true, force: true });
    fs.rmSync(tmpOut, { recursive: true, force: true });
  }
});

test('styles: M-28 regression — Sass map key/value validation and realpath symlink/junction escape rejection', () => {
  // 1. Valid vs invalid Sass map keys
  for (const goodKey of ['color-primary-500', '_color-scheme', 'nc-sidenav-width', 'spacing-2xl']) {
    assert.equal(assertSafeTokenKey(goodKey), goodKey);
  }
  for (const badKey of [
    '',
    '_',
    'foo_bar',
    'color; } body { display: none',
    'color primary',
    'color/*x*/',
    'color:red',
    'color\nbreak',
  ]) {
    assert.throws(() => assertSafeTokenKey(badKey), /Invalid/i, `Expected key rejection for: ${JSON.stringify(badKey)}`);
  }

  // 2. Valid vs unsafe CSS token values
  for (const goodVal of [
    '#0078d4',
    'rgba(0, 120, 212, 0.14)',
    '0 1.6px 3.6px 0 rgba(0, 0, 0, 0.38), 0 0.3px 0.9px 0 rgba(0, 0, 0, 0.30)',
    "'Segoe UI Variable', 'Segoe UI', ui-sans-serif, sans-serif",
    'calc(100% - 2rem)',
    'color-mix(in srgb, var(--color-primary-default) 16%, transparent)',
    'var(--color-basic-1100)',
    '1.5px solid transparent',
    'cubic-bezier(0.33, 0, 0.67, 1)',
    'url(#grad-1)',
    "url('./local-asset.svg')",
  ]) {
    assert.equal(assertSafeCssValue(goodVal), goodVal.trim());
  }
  for (const badVal of [
    '',
    'red; } body { display: none',
    'red { color: blue }',
    'red}',
    'red /* comment */',
    'red */',
    'red\ncolor: blue',
    'red\rcolor: blue',
    'red\0blue',
    "@import 'https://evil.example/a.css'",
    'url(https://evil.example/leak.png)',
    'url("http://evil.example/leak.png")',
    "url('//evil.example/leak.png')",
    'url(javascript:alert(1))',
    'url(vbscript:msgbox(1))',
    'url(data:text/html,<script>alert(1)</script>)',
    '\\75 rl(https://evil.example/x)',
    'rgba(0, 0, 0, 0.5',
    "'unterminated",
  ]) {
    assert.throws(() => assertSafeCssValue(badVal), /Unsafe|Invalid/i, `Expected value rejection for: ${JSON.stringify(badVal)}`);
  }

  // Every committed token line in packages/styles/tokens.css must pass key & value validators
  for (const line of tokensCss.split('\n')) {
    const m = line.match(/^\s*--([a-zA-Z0-9_-]+)\s*:\s*(.+);$/);
    if (!m) continue;
    assertSafeTokenKey(m[1], 'committed token key');
    assertSafeCssValue(m[2], `committed token value for --${m[1]}`);
  }

  const bridgeRefs = [...new Set([...bridgeCss.matchAll(/var\(\s*--([a-zA-Z0-9_-]+)/g)].map((m) => m[1]))];
  const makeFixture = () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nulweld-styles-m28-'));
    const libRoot = path.join(dir, 'src', 'lib');
    fs.mkdirSync(path.join(libRoot, 'styles', 'theming'), { recursive: true });
    fs.mkdirSync(path.join(libRoot, 'styles', 'themes'), { recursive: true });
    fs.mkdirSync(path.join(libRoot, 'widget'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: '@nulweld/theme', version: '0.0.1' }));
    fs.writeFileSync(path.join(dir, 'src', 'index.ts'), `export * from './lib/widget/rc-widget';\n`);
    fs.writeFileSync(
      path.join(libRoot, 'styles', 'theming', '_mapping.scss'),
      `$rc-mapping: (\n  widget-color: #111111,\n${bridgeRefs.map((tok) => `  ${tok}: #222222,`).join('\n')}\n);\n`,
    );
    fs.writeFileSync(path.join(libRoot, 'styles', '_themes.scss'), `@use 'themes/default';\n`);
    fs.writeFileSync(
      path.join(libRoot, 'styles', 'themes', '_default.scss'),
      `$theme: (\n  _color-scheme: light,\n  widget-color: #123456,\n);\n@include rc-register-theme($theme, default, null);\n`,
    );
    fs.writeFileSync(path.join(libRoot, 'styles', '_globals.scss'), `body { color: rc-theme('text-basic-color'); }\n`);
    fs.writeFileSync(path.join(libRoot, 'widget', 'rc-widget.ts'), `@Component({ selector: 'rc-widget' })\nexport class RcWidget {}\n`);
    fs.writeFileSync(path.join(libRoot, 'widget', 'rc-widget.scss'), `.rc-widget { color: rc-theme('widget-color'); }\n`);
    return { dir, libRoot };
  };

  // 3. End-to-end Sass map key/value injection rejected by syncNulweldStyles()
  for (const maliciousTheme of [
    `$theme: (\n  _color-scheme: light,\n  'bad; } body { color': red,\n);\n@include rc-register-theme($theme, default, null);\n`,
    `$theme: (\n  _color-scheme: light,\n  widget-color: red; } body { display: none,\n);\n@include rc-register-theme($theme, default, null);\n`,
    `$theme: (\n  _color-scheme: light,\n  widget-color: url('https://evil.example/exfil'),\n);\n@include rc-register-theme($theme, default, null);\n`,
  ]) {
    const { dir, libRoot } = makeFixture();
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nulweld-styles-m28-out-'));
    try {
      fs.writeFileSync(path.join(libRoot, 'styles', 'themes', '_default.scss'), maliciousTheme);
      assert.throws(() => syncNulweldStyles({ fromDir: dir, outDir }), /Invalid|Unsafe/i);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(outDir, { recursive: true, force: true });
    }
  }

  // 4. Symlink / directory-junction escape rejected for both input reads and output writes
  const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nulweld-styles-m28-outside-'));
  const { dir: inDir, libRoot: inLibRoot } = makeFixture();
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nulweld-styles-m28-out-'));
  try {
    // 4a. Input symlink/junction escape on themes directory
    fs.writeFileSync(
      path.join(outsideDir, '_default.scss'),
      `$theme: (\n  _color-scheme: light,\n  widget-color: #123456,\n);\n@include rc-register-theme($theme, default, null);\n`,
    );
    const themesDir = path.join(inLibRoot, 'styles', 'themes');
    fs.rmSync(themesDir, { recursive: true, force: true });
    fs.symlinkSync(outsideDir, themesDir, process.platform === 'win32' ? 'junction' : 'dir');

    assert.throws(
      () => syncNulweldStyles({ fromDir: inDir, outDir }),
      /Path traversal rejected/i,
      'syncNulweldStyles must reject input symlink/junction escaping libRoot',
    );
    assert.throws(
      () => assertPathInside(inLibRoot, path.join(themesDir, 'nonexistent-new.scss'), 'new file under symlink'),
      /Path traversal rejected/i,
      'assertPathInside must canonicalize nearest existing ancestor for nonexistent targets',
    );

    // 4b. Output symlink/junction escape on components output directory
    const { dir: goodDir } = makeFixture();
    const escapeOut = fs.mkdtempSync(path.join(os.tmpdir(), 'nulweld-styles-m28-out-esc-'));
    const outsideTarget = fs.mkdtempSync(path.join(os.tmpdir(), 'nulweld-styles-m28-out-target-'));
    try {
      fs.symlinkSync(outsideTarget, path.join(escapeOut, 'components'), process.platform === 'win32' ? 'junction' : 'dir');
      assert.throws(
        () => syncNulweldStyles({ fromDir: goodDir, outDir: escapeOut }),
        /Path traversal rejected/i,
        'syncNulweldStyles must reject output symlink/junction escaping outDir',
      );
      assert.equal(
        fs.existsSync(path.join(outsideTarget, 'nc-widget.css')),
        false,
        'Must not write component CSS through an escaping output junction',
      );
    } finally {
      fs.rmSync(goodDir, { recursive: true, force: true });
      fs.rmSync(escapeOut, { recursive: true, force: true });
      fs.rmSync(outsideTarget, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(inDir, { recursive: true, force: true });
    fs.rmSync(outDir, { recursive: true, force: true });
    fs.rmSync(outsideDir, { recursive: true, force: true });
  }
});

test('styles: M-30 regression — dark-theme token & foreground contrast overrides pass WCAG AA (>= 4.5:1) and stay synced', () => {
  assert.deepEqual(DARK_THEME_TOKEN_OVERRIDES, {
    'file-upload-item-error-background': 'alert-danger-subtle-background',
    'input-success-hint-color': 'color-success-300',
    'input-danger-hint-color': 'color-danger-300',
  });

  // 1. Committed tokens.css & nulweld-styles.css carry the dark overrides inside .nc-theme-dark
  for (const [label, css] of [
    ['tokens.css', tokensCss],
    ['nulweld-styles.css', bundleCss],
  ]) {
    const darkStart = css.indexOf('.nc-theme-dark {');
    assert.ok(darkStart !== -1, `${label}: missing .nc-theme-dark block`);
    const darkEnd = css.indexOf('  }', darkStart);
    const darkBlock = css.slice(darkStart, darkEnd);
    assert.ok(
      darkBlock.includes('--file-upload-item-error-background: var(--alert-danger-subtle-background);'),
      `${label}: .nc-theme-dark must override --file-upload-item-error-background`,
    );
    assert.ok(
      darkBlock.includes('--input-success-hint-color: var(--color-success-300);'),
      `${label}: .nc-theme-dark must override --input-success-hint-color`,
    );
    assert.ok(
      darkBlock.includes('--input-danger-hint-color: var(--color-danger-300);'),
      `${label}: .nc-theme-dark must override --input-danger-hint-color`,
    );
  }

  // 2. Committed bridge.css & nulweld-styles.css enforce dark foreground on filled badges, dark selected chips, and warning filled buttons
  for (const [label, css] of [
    ['bridge.css', bridgeCss],
    ['nulweld-styles.css', bundleCss],
  ]) {
    assert.match(
      css,
      /\[ncButton\]\.nc-button-warning\.nc-button-filled\s*\{\s*--ncb-text-on:\s*var\(--color-basic-1100\);\s*\}/,
      `${label}: light warning filled button must set --ncb-text-on: var(--color-basic-1100)`,
    );
    assert.match(
      css,
      /\.nc-badge-warning:not\(\.nc-badge-outline\)\s*\{\s*color:\s*var\(--color-basic-1100\);\s*\}/,
      `${label}: light warning filled badge must use dark foreground`,
    );
    for (const status of ['primary', 'success', 'warning', 'danger', 'info']) {
      assert.ok(
        css.includes(`.nc-theme-dark .nc-badge-${status}:not(.nc-badge-outline)`),
        `${label}: .nc-theme-dark filled ${status} badge must override foreground to dark text`,
      );
    }
    assert.match(
      css,
      /\.nc-theme-dark\s+\.nc-chip-selected\s*\{\s*color:\s*var\(--color-basic-1100\);\s*\}/,
      `${label}: .nc-theme-dark .nc-chip-selected must use dark foreground`,
    );
    assert.match(
      css,
      /\.nc-theme-dark\s+\.nc-file-upload-item-error-msg\s*\{\s*color:\s*var\(--color-danger-300\);\s*\}/,
      `${label}: .nc-theme-dark .nc-file-upload-item-error-msg must use high-contrast danger-300`,
    );
  }

  // 3. Synthetic syncNulweldStyles() deterministically emits DARK_THEME_TOKEN_OVERRIDES
  const tmpFixture = fs.mkdtempSync(path.join(os.tmpdir(), 'nulweld-styles-m30-'));
  const tmpOut = fs.mkdtempSync(path.join(os.tmpdir(), 'nulweld-styles-m30-out-'));
  try {
    const libRoot = path.join(tmpFixture, 'src', 'lib');
    fs.mkdirSync(path.join(libRoot, 'styles', 'theming'), { recursive: true });
    fs.mkdirSync(path.join(libRoot, 'styles', 'themes'), { recursive: true });
    fs.mkdirSync(path.join(libRoot, 'widget'), { recursive: true });
    fs.writeFileSync(path.join(tmpFixture, 'package.json'), JSON.stringify({ name: '@nulweld/theme', version: '0.0.1-m30' }));
    fs.writeFileSync(path.join(tmpFixture, 'src', 'index.ts'), `export * from './lib/widget/rc-widget';\n`);

    const bridgeRefs = [...new Set([...bridgeCss.matchAll(/var\(\s*--([a-zA-Z0-9_-]+)/g)].map((m) => m[1]))];
    const tokSet = new Set([
      ...bridgeRefs,
      'widget-color',
      'file-upload-item-error-background',
      'alert-danger-subtle-background',
      'input-success-hint-color',
      'input-danger-hint-color',
      'color-danger-100',
      'color-success-300',
      'color-success-700',
      'color-danger-300',
      'color-danger-600',
    ]);
    fs.writeFileSync(
      path.join(libRoot, 'styles', 'theming', '_mapping.scss'),
      `$rc-mapping: (\n${[...tokSet].map((tok) => `  ${tok}: #222222,`).join('\n')}\n);\n`,
    );
    fs.writeFileSync(path.join(libRoot, 'styles', '_themes.scss'), `@use 'themes/default';\n@use 'themes/dark';\n`);
    fs.writeFileSync(
      path.join(libRoot, 'styles', 'themes', '_default.scss'),
      `$theme: (\n` +
        `  _color-scheme: light,\n` +
        `  color-danger-100: #fde7e9,\n` +
        `  color-success-300: #9ae08f,\n` +
        `  color-success-700: #094509,\n` +
        `  color-danger-300: #f3a3a6,\n` +
        `  color-danger-600: #bc2f32,\n` +
        `  alert-danger-subtle-background: color-danger-100,\n` +
        `  file-upload-item-error-background: color-danger-100,\n` +
        `  input-success-hint-color: color-success-700,\n` +
        `  input-danger-hint-color: color-danger-600,\n` +
        `  widget-color: #123456,\n` +
        `);\n@include rc-register-theme($theme, default, null);\n`,
    );
    fs.writeFileSync(
      path.join(libRoot, 'styles', 'themes', '_dark.scss'),
      `$theme: (\n` +
        `  _color-scheme: dark,\n` +
        `  alert-danger-subtle-background: rgba(209, 52, 56, 0.14),\n` +
        `  widget-color: #abcdef,\n` +
        `);\n@include rc-register-theme($theme, dark, default);\n`,
    );
    fs.writeFileSync(path.join(libRoot, 'styles', '_globals.scss'), `body { color: rc-theme('text-basic-color'); }\n`);
    fs.writeFileSync(path.join(libRoot, 'widget', 'rc-widget.ts'), `@Component({ selector: 'rc-widget' })\nexport class RcWidget {}\n`);
    fs.writeFileSync(path.join(libRoot, 'widget', 'rc-widget.scss'), `.rc-widget { color: rc-theme('widget-color'); }\n`);

    syncNulweldStyles({ fromDir: tmpFixture, outDir: tmpOut });
    const emittedTokens = fs.readFileSync(path.join(tmpOut, 'tokens.css'), 'utf8');
    const darkBlock = emittedTokens.slice(emittedTokens.indexOf('.nc-theme-dark {'));
    assert.ok(darkBlock.includes('--file-upload-item-error-background: var(--alert-danger-subtle-background);'));
    assert.ok(darkBlock.includes('--input-success-hint-color: var(--color-success-300);'));
    assert.ok(darkBlock.includes('--input-danger-hint-color: var(--color-danger-300);'));
  } finally {
    fs.rmSync(tmpFixture, { recursive: true, force: true });
    fs.rmSync(tmpOut, { recursive: true, force: true });
  }

  // 4. Quantitative WCAG 2.1 contrast verification (>= 4.5:1) against resolved token values
  const hexToRgb = (hex) => {
    const clean = hex.replace('#', '');
    return [parseInt(clean.slice(0, 2), 16), parseInt(clean.slice(2, 4), 16), parseInt(clean.slice(4, 6), 16)];
  };
  const relLum = ([r, g, b]) => {
    const ch = (c) => {
      const s = c / 255;
      return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
    };
    return 0.2126 * ch(r) + 0.7152 * ch(g) + 0.0722 * ch(b);
  };
  const contrast = (rgb1, rgb2) => {
    const l1 = relLum(rgb1);
    const l2 = relLum(rgb2);
    return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
  };
  const composite = (fg, a, bg) => fg.map((c, i) => Math.round(c * a + bg[i] * (1 - a)));

  const darkSurface = hexToRgb('#201f1e');
  const darkText = hexToRgb('#faf9f8');
  const darkFg = hexToRgb('#11100f');
  const errRowBg = composite([209, 52, 56], 0.14, darkSurface);

  const pairs = [
    ['dark NcFileUpload error item text', darkText, errRowBg],
    ['dark NcFileUpload error message', hexToRgb('#f3a3a6'), errRowBg],
    ['dark NcField success hint', hexToRgb('#9ae08f'), darkSurface],
    ['dark NcField danger hint', hexToRgb('#f3a3a6'), darkSurface],
    ['dark filled primary badge / selected chip', darkFg, hexToRgb('#5ba3e6')],
    ['dark filled success badge', darkFg, hexToRgb('#54b054')],
    ['dark filled warning badge', darkFg, hexToRgb('#ffd54f')],
    ['dark filled danger badge', darkFg, hexToRgb('#e74856')],
    ['dark filled info badge', darkFg, hexToRgb('#26c6da')],
    ['light warning filled badge / button', darkFg, hexToRgb('#ffb900')],
  ];
  for (const [name, fg, bg] of pairs) {
    const ratio = contrast(fg, bg);
    assert.ok(ratio >= 4.5, `${name} contrast must be >= 4.5:1 (got ${ratio.toFixed(2)}:1)`);
  }
});

test('styles: M-28 hardening — rejects arbitrary _-prefixed keys, image-set/image/src/expression functions, and url() modifier bypasses', () => {
  // 1. Only allowlisted direct CSS property key (_color-scheme) is accepted among _-prefixed keys
  assert.equal(assertSafeTokenKey('_color-scheme'), '_color-scheme');
  for (const badDirectKey of [
    '_background-image',
    '_background',
    '_display',
    '_position',
    '_content',
    '_behavior',
    '_color-scheme-extra',
  ]) {
    assert.throws(
      () => assertSafeTokenKey(badDirectKey),
      /Invalid/i,
      `Expected _-prefixed key rejection for: ${JSON.stringify(badDirectKey)}`,
    );
  }

  // 2. Rejects image-set(), -webkit-image-set(), image(), src(), expression(), and url() modifier/multi-token bypasses
  for (const bypassVal of [
    'image-set("https://evil.example/a.png" 1x)',
    'IMAGE-SET("https://evil.example/a.png" 1x)',
    '-webkit-image-set("https://evil.example/a.png" 1x)',
    '-moz-image-set("https://evil.example/a.png" 1x)',
    'image("https://evil.example/a.png")',
    'src("https://evil.example/a.png")',
    'expression(alert(1))',
    'url("https://evil.example/leak.png" crossorigin)',
    "url('https://evil.example/leak.png' referrer-policy(no-referrer))",
    'url("./local.svg" crossorigin)',
    'url("https://evil.example/a" "b")',
    'url(https://evil.example/a crossorigin)',
    'url(./local.svg extra-modifier)',
  ]) {
    assert.throws(
      () => assertSafeCssValue(bypassVal),
      /Unsafe|Invalid/i,
      `Expected CSS value rejection for bypass payload: ${JSON.stringify(bypassVal)}`,
    );
  }

  // Safe local relative url() and fragment url() still pass
  assert.equal(assertSafeCssValue('url(#grad-1)'), 'url(#grad-1)');
  assert.equal(assertSafeCssValue("url('./local-asset.svg')"), "url('./local-asset.svg')");

  // 3. End-to-end syncNulweldStyles() rejects arbitrary _-prefixed keys, image-set(), and url() with modifiers
  const bridgeRefs = [...new Set([...bridgeCss.matchAll(/var\(\s*--([a-zA-Z0-9_-]+)/g)].map((m) => m[1]))];
  const makeFixture = () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nulweld-styles-m28b-'));
    const libRoot = path.join(dir, 'src', 'lib');
    fs.mkdirSync(path.join(libRoot, 'styles', 'theming'), { recursive: true });
    fs.mkdirSync(path.join(libRoot, 'styles', 'themes'), { recursive: true });
    fs.mkdirSync(path.join(libRoot, 'widget'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: '@nulweld/theme', version: '0.0.1' }));
    fs.writeFileSync(path.join(dir, 'src', 'index.ts'), `export * from './lib/widget/rc-widget';\n`);
    fs.writeFileSync(
      path.join(libRoot, 'styles', 'theming', '_mapping.scss'),
      `$rc-mapping: (\n  widget-color: #111111,\n${bridgeRefs.map((tok) => `  ${tok}: #222222,`).join('\n')}\n);\n`,
    );
    fs.writeFileSync(path.join(libRoot, 'styles', '_themes.scss'), `@use 'themes/default';\n`);
    fs.writeFileSync(path.join(libRoot, 'styles', '_globals.scss'), `body { color: rc-theme('text-basic-color'); }\n`);
    fs.writeFileSync(path.join(libRoot, 'widget', 'rc-widget.ts'), `@Component({ selector: 'rc-widget' })\nexport class RcWidget {}\n`);
    fs.writeFileSync(path.join(libRoot, 'widget', 'rc-widget.scss'), `.rc-widget { color: rc-theme('widget-color'); }\n`);
    return { dir, libRoot };
  };

  for (const maliciousTheme of [
    `$theme: (\n  _color-scheme: light,\n  _display: none,\n  widget-color: #123456,\n);\n@include rc-register-theme($theme, default, null);\n`,
    `$theme: (\n  _color-scheme: light,\n  widget-color: image-set("https://evil.example/leak.png" 1x),\n);\n@include rc-register-theme($theme, default, null);\n`,
    `$theme: (\n  _color-scheme: light,\n  widget-color: url("https://evil.example/leak.png" crossorigin),\n);\n@include rc-register-theme($theme, default, null);\n`,
  ]) {
    const { dir, libRoot } = makeFixture();
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nulweld-styles-m28b-out-'));
    try {
      fs.writeFileSync(path.join(libRoot, 'styles', 'themes', '_default.scss'), maliciousTheme);
      assert.throws(() => syncNulweldStyles({ fromDir: dir, outDir }), /Invalid|Unsafe/i);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(outDir, { recursive: true, force: true });
    }
  }
});
