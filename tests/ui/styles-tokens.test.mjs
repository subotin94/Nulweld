import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  syncNulweldStyles,
  resolveSourceDir,
  preprocessResolveScss,
  rewriteAngularHostSelectors,
  dedupeCompoundAncestorSelectors,
} from '../../packages/styles/sync-styles.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const STYLES_DIR = path.resolve(__dirname, '../../packages/styles');
const REAL_RC_LIB = path.resolve(__dirname, '../../../resolve-components/libs/resolve-components/src/lib');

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

  assert.equal(manifest.sourcePackage, '@resolve-components/theme');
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

test('styles: preserves official Resolve Fluent design tokens, cascade layers, and zero-waterfall bundle', () => {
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
    assert.equal(defined.has(token), true, `Missing required Resolve token: ${token}`);
  }

  assert.match(tokensCss, /--color-primary-500:\s*#0078d4/i);
  assert.match(tokensCss, /--color-success-500:\s*#107c10/i);
  assert.match(tokensCss, /--color-warning-500:\s*#ffb900/i);
  assert.match(tokensCss, /--color-danger-500:\s*#d13438/i);
  assert.match(tokensCss, /--color-info-500:\s*#00b7c3/i);

  assert.match(tokensCss, /\.rc-theme-default\s*\{[\s\S]*?color-scheme:\s*light;/);
  assert.match(tokensCss, /\.rc-theme-dark\s*\{[\s\S]*?color-scheme:\s*dark;/);

  assert.match(baseCss, /@layer\s+rc\.reset,\s*rc\.tokens,\s*rc\.base,\s*rc\.components;/);
  assert.match(bundleCss, /@layer\s+rc\.reset,\s*rc\.tokens,\s*rc\.base,\s*rc\.components;/);
  assert.doesNotMatch(bundleCss, /@import\s+/i, 'nulweld-styles.css must be zero-waterfall with no @import');

  // Verify docked sidenav stays beneath sticky navbar and desktop layout pins shell scroll cleanly
  assert.match(bridgeCss, /rc-layout\s*\{[\s\S]*?height:\s*100dvh;[\s\S]*?overflow:\s*hidden;/);
  assert.match(bridgeCss, /\.rc-layout-body\s+\.rc-sidenav\.rc-sidenav-mode-side\s*\{\s*z-index:\s*10;\s*\}/);

  // Verify bridge.css & package.json overlay, navbar, tooltip, toast, badge, and mobile fixes
  assert.match(bridgeCss, /\.rc-card\s*\{\s*overflow:\s*visible;\s*\}/);
  assert.match(bridgeCss, /\.rc-navbar\.rc-navbar-color-primary\s+\[rcButton\]\.rc-button-ghost\s*\{/);
  assert.doesNotMatch(bridgeCss, /\.rc-tooltip-overlay\s*\{[^}]*white-space:\s*nowrap/);
  assert.match(bridgeCss, /\.rc-tooltip-overlay\s*\{[^}]*max-width:\s*var\(--tooltip-max-width\)/);
  assert.match(bridgeCss, /rc-toast-container\.rc-toast-container-top-center\s*\{/);
  assert.match(bridgeCss, /rc-toast-container\.rc-toast-container-bottom-center\s*\{/);
  assert.match(bridgeCss, /\.rc-theme-dark\s+\.rc-badge-outline\.rc-badge-warning\s*\{/);
  assert.match(bridgeCss, /\.rc-layout-body\s+\.rc-sidenav\.rc-sidenav-mode-side:not\(\.rc-sidenav-open\)\s*\{/);
  assert.doesNotMatch(bridgeCss, /\.rc-toggle-input-sr/);

  // Verify dark-theme button contrast overrides (WCAG AA >= 4.5:1 token-only)
  assert.match(
    bridgeCss,
    /\.rc-theme-dark\s+\[rcButton\]\.rc-button-primary[\s\S]*?--rcb-text-on:\s*var\(--color-basic-1100\);/,
  );
  assert.match(
    bridgeCss,
    /\.rc-theme-dark\s+\[rcButton\]\.rc-button-ghost\.rc-button-primary:hover:not\(:disabled\):not\(\[aria-disabled='true'\]\):not\(:active\)/,
  );
  assert.match(
    bridgeCss,
    /\.rc-theme-dark\s+\[rcButton\]\.rc-button-secondary\s*\{[\s\S]*?--rcb-color:\s*var\(--color-basic-700\);/,
  );

  // Verify Phase 2 bridge rules for RcAutocomplete, RcDatepicker, RcTree, and RcVirtualScroll
  assert.match(bridgeCss, /\.rc-autocomplete\.rc-autocomplete-loading\s+input\.rc-input\s*\{\s*padding-left:\s*2rem;\s*\}/);
  assert.match(bridgeCss, /\.rc-datepicker-overlay-panel\s*\{[\s\S]*?position:\s*absolute;/);
  assert.match(bridgeCss, /\.rc-datepicker-overlay-panel\.rc-overlay-fixed/);
  assert.match(bridgeCss, /\.rc-datepicker-trigger:focus-within/);
  assert.match(bridgeCss, /:has\(\.rc-datepicker-trigger-input:focus-visible\)/);
  assert.match(bridgeCss, /\.rc-tree-node:focus-visible\s*>\s*\.rc-tree-node-row/);
  assert.match(bridgeCss, /\.rc-virtual-scroll-spacer\s*\{\s*position:\s*relative;\s*width:\s*100%;\s*\}/);
  assert.match(bridgeCss, /\.rc-virtual-scroll-content\s*\{[\s\S]*?position:\s*absolute;/);

  const datepickerCss = fs.readFileSync(path.join(STYLES_DIR, 'components', 'rc-datepicker.css'), 'utf8');
  assert.doesNotMatch(
    datepickerCss,
    /\.rc-datepicker-success\s+\.rc-datepicker-success/,
    'rc-datepicker.css must not contain doubled .rc-datepicker-success selectors',
  );
  assert.match(datepickerCss, /\.rc-datepicker-open\.rc-datepicker-success\s+\.rc-datepicker-trigger/);

  const stylesPkg = JSON.parse(fs.readFileSync(path.join(STYLES_DIR, 'package.json'), 'utf8'));
  assert.equal(stylesPkg.exports['./components/*'], './components/*');
  assert.equal(stylesPkg.exports['./README.md'], './README.md');
  assert.ok(stylesPkg.files.includes('README.md'));

  for (const selector of [
    '.rc-field',
    '.rc-field-label',
    '.rc-field-hint',
    '.rc-field-error',
    '[rcButton]',
    '.rc-card',
    'input.rc-input',
    'rc-select',
    '.rc-badge',
    '.rc-alert',
    '.rc-chip',
    '.rc-toggle',
    '.rc-checkbox',
    '.rc-radio-group',
    '.rc-slider',
    '.rc-spinner',
    '.rc-progress-bar',
    '.rc-tabs',
    '.rc-accordion',
    '.rc-table',
    '.rc-paginator',
    '.rc-dialog',
    'dialog.rc-dialog-native::backdrop',
    '.rc-toast-container',
    '.rc-tooltip-bubble',
    '.rc-menu-panel',
    '.rc-autocomplete',
    '.rc-datepicker',
    '.rc-file-upload',
    '.rc-infinite-scroll',
    '.rc-tree',
    '.rc-virtual-scroll-viewport',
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

test('styles: synthetic-fixture unit tests for syncNulweldStyles, :host(), rc-except-theme, and RESOLVE_COMPONENTS_DIR', () => {
  // 1. Unit tests for preprocessResolveScss / rewriteAngularHostSelectors / dedupeCompoundAncestorSelectors
  const exceptOut = preprocessResolveScss(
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
  const prevEnv = process.env.RESOLVE_COMPONENTS_DIR;
  try {
    const libRoot = path.join(tmpFixture, 'src', 'lib');
    fs.mkdirSync(path.join(libRoot, 'styles', 'theming'), { recursive: true });
    fs.mkdirSync(path.join(libRoot, 'styles', 'themes'), { recursive: true });
    fs.mkdirSync(path.join(libRoot, 'widget'), { recursive: true });

    fs.writeFileSync(
      path.join(tmpFixture, 'package.json'),
      JSON.stringify({ name: '@resolve-components/theme', version: '0.0.1-fixture' }),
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

    // Resolve via RESOLVE_COMPONENTS_DIR env var
    process.env.RESOLVE_COMPONENTS_DIR = tmpFixture;
    assert.equal(resolveSourceDir(), path.resolve(tmpFixture));

    const synthManifest = syncNulweldStyles({ outDir: tmpOut });
    assert.equal(synthManifest.sourceVersion, '0.0.1-fixture');
    assert.equal(synthManifest.componentCount, 1);
    const widgetCss = fs.readFileSync(path.join(tmpOut, 'components', 'rc-widget.css'), 'utf8');
    assert.ok(widgetCss.includes('rc-widget:not(.disabled)'));
    assert.ok(widgetCss.includes('rc-widget.a .slot, rc-widget.b .slot'));
    assert.ok(widgetCss.includes(':root:not(.rc-theme-dark) .light-only'));
    assert.ok(widgetCss.includes('.rc-widget-open.rc-widget-ok .rc-widget-trigger'));
    assert.ok(!widgetCss.includes('.rc-widget-ok .rc-widget-ok'));

    // Invalid path throws clear actionable error mentioning --from and RESOLVE_COMPONENTS_DIR
    assert.throws(
      () => syncNulweldStyles({ fromDir: path.join(tmpFixture, 'nonexistent'), outDir: tmpOut }),
      /RESOLVE_COMPONENTS_DIR|--from/,
    );
  } finally {
    if (prevEnv === undefined) delete process.env.RESOLVE_COMPONENTS_DIR;
    else process.env.RESOLVE_COMPONENTS_DIR = prevEnv;
    fs.rmSync(tmpFixture, { recursive: true, force: true });
    fs.rmSync(tmpOut, { recursive: true, force: true });
  }
});

test('styles: syncNulweldStyles() reproduces byte-identical deterministic output from real source when available', (t) => {
  const realSource = process.env.RESOLVE_COMPONENTS_DIR || REAL_RC_LIB;
  if (!fs.existsSync(realSource)) {
    t.skip('Sibling resolve-components source repo not present');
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
    () => preprocessResolveScss(`@include rc-for-theme('dark} body { color: red') { .a { color: blue; } }`, 'rc-x'),
    /Invalid theme name/i,
  );
  assert.throws(
    () => preprocessResolveScss(`@include rc-except-theme('dark) { .bad') { .a { color: blue; } }`, 'rc-x'),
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
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: '@resolve-components/theme', version: '0.0.1' }));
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
      assert.equal(fs.existsSync(path.join(compOut, 'rc-widget.css')), false, 'must not write component CSS before verification passes');
      assert.equal(fs.existsSync(path.join(compOut, 'rc-stale.css')), true, 'must not prune stale files when verification fails');

      // Fix token and re-run -> writes rc-widget.css and prunes rc-stale.css while keeping non-rc files
      fs.writeFileSync(path.join(libRoot, 'widget', 'rc-widget.scss'), `.rc-widget { color: rc-theme('widget-color'); }\n`);
      syncNulweldStyles({ fromDir: dir, outDir });
      assert.equal(fs.existsSync(path.join(compOut, 'rc-widget.css')), true);
      assert.equal(fs.existsSync(path.join(compOut, 'rc-stale.css')), false, 'stale rc-*.css must be pruned');
      assert.equal(fs.existsSync(path.join(compOut, 'README.txt')), true, 'non-rc-*.css files must not be deleted');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(outDir, { recursive: true, force: true });
    }
  }
});
