import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { compileScss } from '../../packages/cli/scss-compiler.mjs';

/**
 * Create an isolated temporary directory populated with fixture files, run `fn`, and clean up.
 * @param {Record<string, string>} files
 * @param {(dir: string) => void | Promise<void>} fn
 */
async function withTempProject(files, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nulweld-scss-test-'));
  try {
    for (const [rel, content] of Object.entries(files)) {
      const full = path.join(dir, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content, 'utf8');
    }
    await fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// 1. Comments & URL Preservation
// ---------------------------------------------------------------------------

test('scss: strips // single-line and /* block */ comments without corrupting URLs or strings', () => {
  const src = `
// Top-level comment with { braces } and $fake-var
.hero {
  /* Multi-line
     comment with // inside and { fake } */
  background-image: url(https://cdn.example.com/hero.png); // trailing comment
  background-color: #fff;
  mask-image: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg'//%3E%3C/svg%3E");
  content: "http://nulweld.dev // keep me"; // strip me
  --icon: url(http://example.com/a.svg);
}
`;
  const { css, dependencies } = compileScss(src, 'hero.scss');
  assert.deepEqual(dependencies, []);
  assert.doesNotMatch(css, /Top-level comment/);
  assert.doesNotMatch(css, /trailing comment/);
  assert.doesNotMatch(css, /strip me/);
  assert.match(css, /url\(https:\/\/cdn\.example\.com\/hero\.png\)/);
  assert.match(css, /data:image\/svg\+xml,%3Csvg xmlns='http:\/\/www\.w3\.org\/2000\/svg'\/\/%3E%3C\/svg%3E/);
  assert.match(css, /content:\s*"http:\/\/nulweld\.dev \/\/ keep me";/);
  assert.match(css, /--icon:\s*url\(http:\/\/example\.com\/a\.svg\);/);
});

// ---------------------------------------------------------------------------
// 2. Variables, Block Scoping, !default, !global, Interpolation
// ---------------------------------------------------------------------------

test('scss: supports $variables, !default, !global, block scoping, and #{$var} interpolation', () => {
  const src = `
$gap: 16px;
$gap: 99px !default; // must NOT overwrite 16px
$primary: #0078d4 !default;
$color: red;
$prefix: 'demo';
$side: left;

.#{$prefix}-card {
  $color: blue; // block-scoped shadow
  color: $color;
  gap: $gap;
  margin-#{$side}: $gap;
  border-color: $primary;
  content: "Prefix: #{$prefix}";
}

.#{$prefix}-other {
  color: $color; // outer scope remains red
}

.global-setter {
  $color: green !global;
}

.after-global {
  color: $color; // updated by !global
}
`;
  const { css } = compileScss(src, 'vars.scss');
  assert.match(css, /\.demo-card\s*\{[\s\S]*?color:\s*blue;[\s\S]*?gap:\s*16px;[\s\S]*?margin-left:\s*16px;[\s\S]*?border-color:\s*#0078d4;[\s\S]*?content:\s*"Prefix: demo";/);
  assert.match(css, /\.demo-other\s*\{\s*color:\s*red;\s*\}/);
  assert.match(css, /\.after-global\s*\{\s*color:\s*green;\s*\}/);
});

// ---------------------------------------------------------------------------
// 3. @use, @import Partials, Namespaces, Dependencies, Native CSS @import
// ---------------------------------------------------------------------------

test('scss: resolves @use (alias, default ns, as *, _partial, _index.scss) and tracks dependencies', async () => {
  await withTempProject(
    {
      'styles/_tokens.scss': `
$space-md: 1rem;
$accent: #0078d4;
.emitted-once { display: block; }
`,
      'styles/helpers/_index.scss': `
$radius: 8px;
@mixin pill($pad: 0.5rem) {
  border-radius: $radius;
  padding: $pad;
}
`,
      'styles/_mixins.scss': `
$card-pad: 1.25rem;
@mixin surface {
  padding: $card-pad;
  background: var(--card-background-color);
}
`,
      'app.scss': `
@use './styles/tokens' as t;
@use './styles/tokens' as t2; // duplicate @use must emit CSS once
@use './styles/helpers';
@use './styles/mixins' as *;

.panel {
  @include surface;
  @include helpers.pill(0.75rem);
  gap: t.$space-md;
  border-color: t2.$accent;
}
`,
    },
    (dir) => {
      const entry = path.join(dir, 'app.scss');
      const src = fs.readFileSync(entry, 'utf8');
      const { css, dependencies } = compileScss(src, entry, { rootDir: dir });

      assert.equal(dependencies.length, 3);
      assert.ok(dependencies.some((d) => d.endsWith(path.join('styles', '_tokens.scss'))));
      assert.ok(dependencies.some((d) => d.endsWith(path.join('styles', 'helpers', '_index.scss'))));
      assert.ok(dependencies.some((d) => d.endsWith(path.join('styles', '_mixins.scss'))));

      // Emitted once despite two @use directives
      const emittedMatches = css.match(/\.emitted-once\s*\{/g) || [];
      assert.equal(emittedMatches.length, 1);

      assert.match(css, /\.panel\s*\{[\s\S]*?padding:\s*1\.25rem;[\s\S]*?background:\s*var\(--card-background-color\);[\s\S]*?border-radius:\s*8px;[\s\S]*?padding:\s*0\.75rem;[\s\S]*?gap:\s*1rem;[\s\S]*?border-color:\s*#0078d4;/);
    },
  );
});

test('scss: @import inlines SCSS partials and preserves native CSS @import untouched', async () => {
  await withTempProject(
    {
      '_vars.scss': `$brand: #107c10 !default;`,
      '_extra.scss': `.imported-class { color: $brand; }`,
      'main.scss': `
@import url("https://fonts.example.com/ui.css");
@import "legacy.css";
$brand: #0078d4;
@import 'vars', 'extra';
.main { border-color: $brand; }
`,
    },
    (dir) => {
      const entry = path.join(dir, 'main.scss');
      const { css, dependencies } = compileScss(fs.readFileSync(entry, 'utf8'), entry, { rootDir: dir });
      assert.equal(dependencies.length, 2);
      assert.match(css, /@import url\("https:\/\/fonts\.example\.com\/ui\.css"\);/);
      assert.match(css, /@import "legacy\.css";/);
      assert.match(css, /\.imported-class\s*\{\s*color:\s*#0078d4;\s*\}/);
      assert.match(css, /\.main\s*\{\s*border-color:\s*#0078d4;\s*\}/);
    },
  );
});

// ---------------------------------------------------------------------------
// 4. Security: Path Traversal, Circular Imports, Max Depth
// ---------------------------------------------------------------------------

test('scss security: blocks path traversal escaping rootDir, circular imports, and excessive depth', async () => {
  await withTempProject(
    {
      'secret.scss': `$leaked: red;`,
      'app/entry.scss': `@use '../secret';\n.a { color: secret.$leaked; }`,
      'app/a.scss': `@use './b';`,
      'app/b.scss': `@use './a';`,
    },
    (dir) => {
      const appDir = path.join(dir, 'app');

      // Traversal escape outside rootDir=appDir
      assert.throws(
        () => compileScss(fs.readFileSync(path.join(appDir, 'entry.scss'), 'utf8'), path.join(appDir, 'entry.scss'), { rootDir: appDir }),
        /path traversal blocked/i,
      );

      // Non-existent traversal escape still blocked before fs probe
      assert.throws(
        () => compileScss(`@import '../../../etc/passwd';`, path.join(appDir, 'entry.scss'), { rootDir: appDir }),
        /path traversal blocked/i,
      );

      // Circular import detection
      assert.throws(
        () => compileScss(fs.readFileSync(path.join(appDir, 'a.scss'), 'utf8'), path.join(appDir, 'a.scss'), { rootDir: appDir }),
        /Circular SCSS import/i,
      );
    },
  );

  // Recursive mixin depth guard
  const recursiveMixin = `
@mixin loop {
  @include loop;
}
.x { @include loop; }
`;
  assert.throws(
    () => compileScss(recursiveMixin, 'loop.scss', { maxDepth: 8 }),
    /maximum recursion depth/i,
  );
});

// ---------------------------------------------------------------------------
// 5. @mixin, @include, Default/Keyword Args, @content, @if/@else
// ---------------------------------------------------------------------------

test('scss: @mixin, default & keyword args, @content, @if/@else, and Dart Sass cascade order', () => {
  const src = `
$bp-mobile: 768px;

@mixin card-box($pad: 1rem, $bordered: true) {
  padding: $pad;
  @if $bordered == true {
    border: 1px solid var(--border-basic-color);
  } @else {
    border: none;
  }
}

@mixin mobile {
  @media (max-width: #{$bp-mobile}) {
    @content;
  }
}

.sidebar {
  $local-color: var(--text-basic-color);
  width: 248px;
  @include card-box($bordered: false, $pad: 0.75rem);

  @include mobile {
    width: 100%;
    color: $local-color;
    .nav-item {
      padding: 0.5rem;
    }
  }

  background: var(--sidenav-background);
}
`;
  const { css } = compileScss(src, 'mixins.scss');

  // Direct declarations (including background after @include mobile) MUST precede @media
  const sidebarRuleIdx = css.indexOf('.sidebar {');
  const mediaRuleIdx = css.indexOf('@media (max-width: 768px)');
  assert.ok(sidebarRuleIdx >= 0 && mediaRuleIdx > sidebarRuleIdx, 'Own rule declarations must precede bubbled @media');

  assert.match(css, /\.sidebar\s*\{[\s\S]*?width:\s*248px;[\s\S]*?padding:\s*0\.75rem;[\s\S]*?border:\s*none;[\s\S]*?background:\s*var\(--sidenav-background\);/);
  assert.match(css, /@media \(max-width: 768px\)\s*\{[\s\S]*?\.sidebar\s*\{[\s\S]*?width:\s*100%;[\s\S]*?color:\s*var\(--text-basic-color\);[\s\S]*?\}[\s\S]*?\.sidebar \.nav-item\s*\{\s*padding:\s*0\.5rem;\s*\}/);
});

// ---------------------------------------------------------------------------
// 6. Deep Nesting, & Parent Selector, Comma Lists, Modern CSS Preservation
// ---------------------------------------------------------------------------

test('scss: expands nested rules, & parent selectors, comma lists, and preserves modern CSS', () => {
  const src = `
.btn, .chip {
  color: var(--text-basic-color);
  background: color-mix(in srgb, var(--color-primary-default) 12%, transparent);
  width: calc(100% - 2rem);

  &:hover, &:focus-visible {
    outline: 2px solid var(--focus-ring-color);
  }

  &--active {
    font-weight: 600;
  }

  &::after {
    content: '';
  }

  .nc-theme-dark & {
    border-color: var(--border-basic-color-2);
  }

  &:has(.icon, .badge) > span {
    margin-left: 0.25rem;
  }
}
`;
  const { css } = compileScss(src, 'nesting.scss');
  assert.match(css, /\.btn, \.chip\s*\{[\s\S]*?color-mix\(in srgb, var\(--color-primary-default\) 12%, transparent\)[\s\S]*?calc\(100% - 2rem\)/);
  assert.match(css, /\.btn:hover, \.btn:focus-visible, \.chip:hover, \.chip:focus-visible\s*\{/);
  assert.match(css, /\.btn--active, \.chip--active\s*\{/);
  assert.match(css, /\.btn::after, \.chip::after\s*\{/);
  assert.match(css, /\.nc-theme-dark \.btn, \.nc-theme-dark \.chip\s*\{/);
  assert.match(css, /\.btn:has\(\.icon, \.badge\) > span, \.chip:has\(\.icon, \.badge\) > span\s*\{/);
});

// ---------------------------------------------------------------------------
// 7. @media, @supports, @container, @layer Bubbling & @keyframes Preservation
// ---------------------------------------------------------------------------

test('scss: bubbles @media/@supports/@container/@layer and preserves @keyframes and @layer statements', () => {
  const src = `
@layer nc.reset, nc.tokens, nc.components;

$fade-name: fade-in;

@layer nc.components {
  .card {
    display: grid;

    @supports (container-type: inline-size) {
      container-type: inline-size;
    }

    @media screen {
      @media (min-width: 900px) {
        grid-template-columns: 1fr 1fr;
      }
    }
  }
}

@keyframes #{$fade-name} {
  0%, 100% {
    opacity: 0;
  }
  50% {
    opacity: 1;
  }
}
`;
  const { css } = compileScss(src, 'at-rules.scss');
  assert.match(css, /@layer nc\.reset, nc\.tokens, nc\.components;/);
  assert.match(css, /@layer nc\.components\s*\{[\s\S]*?\.card\s*\{\s*display:\s*grid;\s*\}/);
  assert.match(css, /@supports \(container-type: inline-size\)\s*\{\s*\.card\s*\{\s*container-type:\s*inline-size;\s*\}\s*\}/);
  assert.match(css, /@media screen and \(min-width: 900px\)\s*\{\s*\.card\s*\{\s*grid-template-columns:\s*1fr 1fr;\s*\}\s*\}/);
  assert.match(css, /@keyframes fade-in\s*\{\s*0%, 100%\s*\{\s*opacity:\s*0;\s*\}\s*50%\s*\{\s*opacity:\s*1;\s*\}\s*\}/);
});

// ---------------------------------------------------------------------------
// 8. Clear Syntax & Reference Error Reporting
// ---------------------------------------------------------------------------

test('scss: throws descriptive errors on unclosed braces and undefined variables/mixins', () => {
  assert.throws(() => compileScss('.broken { color: red;', 'broken.scss'), /Unclosed '\{' in .*broken\.scss:1:9/);
  assert.throws(() => compileScss('.x { color: $missing; }', 'missing.scss'), /Undefined SCSS variable "\$missing"/);
  assert.throws(() => compileScss('.x { @include nope; }', 'nope.scss'), /Undefined SCSS mixin "nope"/);
});

test('scss: transitive @use lexical closure, parent-dir partial inside rootDir, and @container bubbling', async () => {
  await withTempProject(
    {
      'styles/_tokens.scss': `$gutter: 1.5rem;`,
      'styles/_mixins.scss': `
@use './tokens' as tok;
@mixin panel-grid {
  display: grid;
  gap: tok.$gutter;
}
`,
      'pages/orders.scss': `
@use '../styles/mixins' as *;
.orders-shell {
  @include panel-grid;
  @container orders (min-width: 600px) {
    &.compact {
      grid-template-columns: 1fr 1fr;
    }
  }
}
`,
    },
    (dir) => {
      const entry = path.join(dir, 'pages', 'orders.scss');
      const { css, dependencies } = compileScss(fs.readFileSync(entry, 'utf8'), entry, { rootDir: dir });
      assert.equal(dependencies.length, 2);
      assert.match(css, /\.orders-shell\s*\{[\s\S]*?display:\s*grid;[\s\S]*?gap:\s*1\.5rem;/);
      assert.match(
        css,
        /@container orders \(min-width: 600px\)\s*\{\s*\.orders-shell\.compact\s*\{\s*grid-template-columns:\s*1fr 1fr;\s*\}\s*\}/,
      );
    },
  );
});

test('scss: supports #{&} selector interpolation, @each, and @for loops', () => {
  const src = `
.nc-tabs-tab {
  @each $status in primary, success, danger {
    &-active#{&}-#{$status} {
      color: var(--color-#{$status}-default);
    }
  }
}

@for $i from 1 through 3 {
  .col-#{$i} {
    order: $i;
  }
}
`;
  const { css } = compileScss(src, 'loops.scss');
  assert.match(css, /\.nc-tabs-tab-active\.nc-tabs-tab-primary\s*\{\s*color:\s*var\(--color-primary-default\);\s*\}/);
  assert.match(css, /\.nc-tabs-tab-active\.nc-tabs-tab-success\s*\{\s*color:\s*var\(--color-success-default\);\s*\}/);
  assert.match(css, /\.nc-tabs-tab-active\.nc-tabs-tab-danger\s*\{\s*color:\s*var\(--color-danger-default\);\s*\}/);
  assert.match(css, /\.col-1\s*\{\s*order:\s*1;\s*\}/);
  assert.match(css, /\.col-2\s*\{\s*order:\s*2;\s*\}/);
  assert.match(css, /\.col-3\s*\{\s*order:\s*3;\s*\}/);
});

// ---------------------------------------------------------------------------
// 9. Regression Tests: @content Forwarding, Scoping, @each, url(), @media, Security
// ---------------------------------------------------------------------------

test('scss: forwards @content through wrapper mixins without recursion and isolates contentless @include', () => {
  const src = `
@mixin inner {
  .in {
    @content;
  }
  .in-again {
    @content;
  }
}

@mixin wrapper {
  @include inner {
    @content;
  }
}

@mixin no-leak-inner {
  .empty {
    @content;
  }
}

@mixin no-leak-outer {
  .has-content {
    @content;
  }
  @include no-leak-inner;
}

@include wrapper {
  color: red;
}

@include no-leak-outer {
  background: blue;
}
`;
  const { css } = compileScss(src, 'content-forward.scss');
  assert.match(css, /\.in\s*\{\s*color:\s*red;\s*\}/);
  assert.match(css, /\.in-again\s*\{\s*color:\s*red;\s*\}/);
  assert.match(css, /\.has-content\s*\{\s*background:\s*blue;\s*\}/);
  assert.doesNotMatch(css, /\.empty/);
});

test('scss: reassigns outer variables inside @if, @each, and @for control-flow blocks', () => {
  const src = `
$bg: white;
@if true {
  $bg: black;
}

$last: none;
@each $item in alpha, beta {
  $last: $item;
}

$step: 0;
@for $i from 1 through 3 {
  $step: $i;
}

.card {
  $local: 1px;
  @if true {
    $local: 4px;
  }
  background: $bg;
  content: "#{$last}";
  z-index: $step;
  border-width: $local;
}
`;
  const { css } = compileScss(src, 'control-flow-var.scss');
  assert.match(css, /\.card\s*\{[\s\S]*?background:\s*black;[\s\S]*?content:\s*"beta";[\s\S]*?z-index:\s*3;[\s\S]*?border-width:\s*4px;/);
});

test('scss: @each handles single-entry maps, quoted strings with spaces, and 3+ loop variables', () => {
  const src = `
@each $k, $v in (primary: #0078d4) {
  .tone-#{$k} {
    color: $v;
  }
}

@each $font in "Segoe UI" "Helvetica Neue" {
  .f {
    font-family: $font;
  }
}

@each $name, $size, $weight in (sm 12px 400, lg 16px 700) {
  .text-#{$name} {
    font-size: $size;
    font-weight: $weight;
  }
}
`;
  const { css } = compileScss(src, 'each-advanced.scss');
  assert.match(css, /\.tone-primary\s*\{\s*color:\s*#0078d4;\s*\}/);
  assert.doesNotMatch(css, /\.tone-primary:/);
  assert.match(css, /font-family:\s*"Segoe UI";/);
  assert.match(css, /font-family:\s*"Helvetica Neue";/);
  assert.match(css, /\.text-sm\s*\{\s*font-size:\s*12px;\s*font-weight:\s*400;\s*\}/);
  assert.match(css, /\.text-lg\s*\{\s*font-size:\s*16px;\s*font-weight:\s*700;\s*\}/);
});

test('scss: url($var), multi-string unquote(), string-aware @if parens, @media Cartesian product, @starting-style/@scope, and preserved at-rule control flow', () => {
  const src = `
$icon: "/assets/check.svg";
$fonts: "Segoe UI", "Arial";
$include-swap: true;

.icon {
  background: url($icon) no-repeat;
  font-family: #{$fonts};
  @if ("a)b" == "a)b") and (")" == ")") {
    opacity: 1;
  }
  @starting-style {
    opacity: 0;
  }
  @scope (.theme) to (.reset) {
    color: inherit;
  }
}

@media screen, print {
  @media (min-width: 600px), (orientation: landscape) {
    .grid {
      display: grid;
    }
  }
}

@font-face {
  font-family: "Inter";
  @if $include-swap {
    font-display: swap;
  }
}

@keyframes pulse {
  @each $stop, $op in (0%: 0, 100%: 1) {
    #{$stop} {
      opacity: $op;
    }
  }
}
`;
  const { css } = compileScss(src, 'advanced-features.scss');
  assert.match(css, /background:\s*url\("\/assets\/check\.svg"\) no-repeat;/);
  assert.match(css, /font-family:\s*"Segoe UI", "Arial";/);
  assert.match(css, /\.icon\s*\{[\s\S]*?opacity:\s*1;/);
  assert.match(css, /@starting-style\s*\{\s*\.icon\s*\{\s*opacity:\s*0;\s*\}\s*\}/);
  assert.match(css, /@scope \(\.theme\) to \(\.reset\)\s*\{\s*\.icon\s*\{\s*color:\s*inherit;\s*\}\s*\}/);
  assert.match(
    css,
    /@media screen and \(min-width: 600px\), screen and \(orientation: landscape\), print and \(min-width: 600px\), print and \(orientation: landscape\)\s*\{/,
  );
  assert.match(css, /@font-face\s*\{[\s\S]*?font-display:\s*swap;/);
  assert.match(css, /@keyframes pulse\s*\{[\s\S]*?0%\s*\{\s*opacity:\s*0;\s*\}[\s\S]*?100%\s*\{\s*opacity:\s*1;\s*\}/);
});

test('scss: throws clear errors on unsupported @forward, @extend, @use ... with, and non-stylesheet partials', async () => {
  assert.throws(() => compileScss(`@forward './tokens';`, 'fwd.scss'), /Unsupported SCSS directive "@forward"/i);
  assert.throws(() => compileScss(`.a { @extend .b; }`, 'ext.scss'), /Unsupported SCSS directive "@extend"/i);
  assert.throws(
    () => compileScss(`@use './tokens' with ($primary: red);`, 'with.scss'),
    /Unsupported SCSS feature "@use \.\.\. with/i,
  );

  await withTempProject(
    {
      'secrets.txt': 'TOP_SECRET=1',
      'entry.scss': `@use './secrets.txt';`,
    },
    (dir) => {
      const entry = path.join(dir, 'entry.scss');
      assert.throws(
        () => compileScss(fs.readFileSync(entry, 'utf8'), entry, { rootDir: dir }),
        /Cannot resolve SCSS partial|non-stylesheet/i,
      );
    },
  );
});

test('scss: supports negative namespaced vars, leading-hyphen private vars, not(...), parenthesized boolean comparisons, @at-root diagnostics, and @use "." at rootDir', async () => {
  // 1. Leading-hyphen private vars, not(...), and recursive parenthesized boolean comparisons
  const exprSrc = `
$-secret: 12px;
$a: 1;
$disabled: false;

.box {
  padding: $-secret;
  margin: -$-secret;
  @if not($disabled) {
    display: flex;
  }
  @if not($a == 2) {
    position: relative;
  }
  @if ($a == 1) == true {
    opacity: 1;
  }
  @if ($a == 2) == false {
    z-index: 5;
  }
  @if ($a == 1) != ($a == 2) {
    overflow: hidden;
  }
  @if ("a)b") == "a)b" {
    visibility: visible;
  }
}
`;
  const { css: exprCss } = compileScss(exprSrc, 'expr.scss');
  assert.match(exprCss, /padding:\s*12px;/);
  assert.match(exprCss, /margin:\s*-12px;/);
  assert.match(exprCss, /display:\s*flex;/);
  assert.match(exprCss, /position:\s*relative;/);
  assert.match(exprCss, /opacity:\s*1;/);
  assert.match(exprCss, /z-index:\s*5;/);
  assert.match(exprCss, /overflow:\s*hidden;/);
  assert.match(exprCss, /visibility:\s*visible;/);

  // 2. Unsupported @at-root throws clear diagnostic instead of leaking invalid CSS
  assert.throws(
    () => compileScss(`.card {\n  @at-root .escaped { color: red; }\n}`, 'atroot.scss'),
    /Unsupported SCSS directive "@at-root" in .*atroot\.scss:2:3/i,
  );

  // 3. Negative namespaced vars (-tokens.$gap), `@use "."` / `@use "./"` at rootDir, and Windows case-insensitive dedup
  await withTempProject(
    {
      '_index.scss': `
$gap: 16px;
.from-root-index { display: grid; }
`,
      '_tokens.scss': `
$gap: 8px;
.from-tokens { color: blue; }
`,
      'app.scss': `
@use '.' as rootIdx;
@use './' as rootIdx2;
@use './tokens' as tokens;
@use './TOKENS' as tokensDup;

.panel {
  margin: -tokens.$gap;
  padding: 0 -rootIdx.$gap;
  transform: translateX(-tokens.$gap);
  gap: rootIdx2.$gap;
  border-width: tokensDup.$gap;
}
`,
    },
    (dir) => {
      const entry = path.join(dir, 'app.scss');
      const src = fs.readFileSync(entry, 'utf8');
      // On POSIX (case-sensitive FS), skip the uppercase ./TOKENS line; on Windows, test case-insensitive dedup
      const effectiveSrc = process.platform === 'win32'
        ? src
        : src.replace("@use './TOKENS' as tokensDup;\n", '').replace('  border-width: tokensDup.$gap;\n', '');
      const { css, dependencies } = compileScss(effectiveSrc, entry, { rootDir: dir });

      assert.match(css, /margin:\s*-8px;/);
      assert.match(css, /padding:\s*0 -16px;/);
      assert.match(css, /transform:\s*translateX\(-8px\);/);
      assert.match(css, /gap:\s*16px;/);
      if (process.platform === 'win32') {
        assert.match(css, /border-width:\s*8px;/);
      }

      // Root _index.scss and _tokens.scss each emitted once & deduplicated in dependencies
      assert.equal((css.match(/\.from-root-index\s*\{/g) || []).length, 1);
      assert.equal((css.match(/\.from-tokens\s*\{/g) || []).length, 1);
      assert.equal(dependencies.length, 2);
    },
  );
});

test('scss M-21 & M-22: AST-first @if conditions, quote/unit comparisons, !default !global, CSS custom props, unclosed @mixin (, and spaceless flags', () => {
  // 1. AST-first @if evaluation: $var containing `or true` cannot inject operators, short-circuiting works,
  //    `"false" == false` is false (and `"false"` is truthy), convertible units compare accurately,
  //    spaceless `!default`/`!global`, `!default !global` checks root scope, and `--*` preserves bare `$tokens`.
  const src = `
$expr-like: a or true;
$quoted-false: "false";
$unquoted-false: false;
$gap: 12px;
$spaceless: 10px!default;
$spaceless: 99px!default;
$quoted-flag: "keep!default";
$after-quote: "val"!default;
$after-quote: "override"!default;

.local-global-default {
  $root-only: local-shadow;
  $root-only: global-default!default!global;
  color: $root-only;
}

.check {
  --currency: $USD;
  --interpolated: #{$gap};
  padding: $spaceless;
  content: $quoted-flag;
  --after-quote: #{$after-quote};
  border-color: $root-only;

  @if $expr-like == other {
    --injected-op: fail;
  } @else {
    --injected-op: pass;
  }

  @if $quoted-false == false {
    --quote-eq: fail;
  } @else {
    --quote-eq: pass;
  }

  @if $quoted-false {
    --quote-truthy: pass;
  }

  @if $unquoted-false == false and 1in == 96px and 1000ms == 1s and 20px > 10px {
    --unit-eq: pass;
  }

  @if 10px == 2rem {
    --incompat-eq: fail;
  } @else {
    --incompat-eq: pass;
  }

  @if false and $never-defined == 1 {
    --short-circuit: fail;
  } @else {
    --short-circuit: pass;
  }
}
`;
  const { css } = compileScss(src, 'm21-m22.scss');
  assert.match(css, /\.local-global-default\s*\{\s*color:\s*local-shadow;\s*\}/);
  assert.match(css, /--currency:\s*\$USD;/);
  assert.match(css, /--interpolated:\s*12px;/);
  assert.match(css, /padding:\s*10px;/);
  assert.match(css, /content:\s*"keep!default";/);
  assert.match(css, /--after-quote:\s*val;/);
  assert.match(css, /border-color:\s*global-default;/);
  assert.match(css, /--injected-op:\s*pass;/);
  assert.doesNotMatch(css, /--injected-op:\s*fail/);
  assert.match(css, /--quote-eq:\s*pass;/);
  assert.doesNotMatch(css, /--quote-eq:\s*fail/);
  assert.match(css, /--quote-truthy:\s*pass;/);
  assert.match(css, /--unit-eq:\s*pass;/);
  assert.match(css, /--incompat-eq:\s*pass;/);
  assert.match(css, /--short-circuit:\s*pass;/);

  // 2. Incompatible units in relational comparison (`10px > 2rem`) MUST throw
  assert.throws(
    () => compileScss(`@if 10px > 2rem { .x { color: red; } }`, 'incompat-unit.scss'),
    /Incompatible units "px" and "rem"/i,
  );

  // 3. Unclosed `(` in `@mixin` parameter list MUST throw SyntaxError
  assert.throws(
    () => compileScss(`@mixin broken($a: 10px { .x { padding: $a; } }`, 'bad-mixin.scss'),
    (err) => err instanceof SyntaxError && /Unclosed '\(' in @mixin/i.test(err.message),
  );
  assert.throws(
    () => compileScss(`@mixin broken-q($a: "a)b" { .x { content: $a; } }`, 'bad-mixin-q.scss'),
    (err) => err instanceof SyntaxError && /Unclosed '\(' in @mixin/i.test(err.message),
  );
});

test('scss (L-6): preserves literal $ tokens in --* custom properties inside @keyframes and @property while interpolating #{$var}', () => {
  const src = `
$accent: #0078d4;
@keyframes pulse-currency {
  from {
    --currency: $USD;
    --accent-val: #{$accent};
    opacity: 0;
  }
  to {
    --currency: $EUR;
    opacity: 1;
  }
}
@property --price-label {
  --raw-token: $CAD;
  --interpolated-token: #{$accent};
  syntax: '*';
  inherits: false;
}
`;
  const { css } = compileScss(src, 'l6-preserved-custom-props.scss');
  assert.match(css, /--currency:\s*\$USD;/);
  assert.match(css, /--currency:\s*\$EUR;/);
  assert.match(css, /--accent-val:\s*#0078d4;/);
  assert.match(css, /--raw-token:\s*\$CAD;/);
  assert.match(css, /--interpolated-token:\s*#0078d4;/);
});

// ---------------------------------------------------------------------------
// 10. @function / @return, @error, Built-in sass:map, and Workspace Aliases
// ---------------------------------------------------------------------------

test('scss: supports @function/@return (direct values, #{...} interpolation, CSS functions, keyword/default/rest args, closures, @if/@each/@for)', async () => {
  await withTempProject(
    {
      '_helpers.scss': `
$prefix: 'rf';

@function token-var($name, $fallback: transparent) {
  @return var(--#{$prefix}-#{$name}, #{$fallback});
}

@function pick-first($needle, $candidates...) {
  @each $item in $candidates {
    @if $item == $needle {
      @return found-#{$item};
    }
  }
  @return missing;
}

@function step-label($target) {
  @for $i from 1 through 5 {
    @if $i == $target {
      @return step-#{$i};
    }
  }
  @return out-of-range;
}
`,
      'main.scss': `
@use './helpers' as h;
@use './helpers' as *;

@function make-border($width: 1px, $style: solid, $color: currentColor) {
  @return $width $style $color;
}

@function wrap-token($name) {
  @return token-var($name, #f4ca6c);
}

.card {
  --card-border: #{token-var('border-warm', #755b38)};
  color: h.token-var('text-primary', #efe6d5);
  border: make-border($color: token-var('border-focus', #f4ca6c), $width: 2px);
  background: linear-gradient(
    110deg,
    transparent 30%,
    color-mix(in srgb, #{wrap-token('accent-gold-bright')} 30%, transparent) 50%,
    transparent 70%
  );
  margin-top: -token-var('spacing-md', 1rem);
  --match: #{pick-first(beta, alpha, beta, gamma)};
  --miss: #{pick-first(delta, alpha, beta)};
  --step: #{step-label(3)};
}
`,
    },
    (dir) => {
      const entry = path.join(dir, 'main.scss');
      const { css } = compileScss(fs.readFileSync(entry, 'utf8'), entry, { rootDir: dir });
      assert.match(css, /--card-border:\s*var\(--rf-border-warm, #755b38\);/);
      assert.match(css, /color:\s*var\(--rf-text-primary, #efe6d5\);/);
      assert.match(css, /border:\s*2px solid var\(--rf-border-focus, #f4ca6c\);/);
      assert.match(
        css,
        /color-mix\(in srgb, var\(--rf-accent-gold-bright, #f4ca6c\) 30%, transparent\)/,
      );
      assert.match(css, /margin-top:\s*-var\(--rf-spacing-md, 1rem\);/);
      assert.match(css, /--match:\s*found-beta;/);
      assert.match(css, /--miss:\s*missing;/);
      assert.match(css, /--step:\s*step-3;/);
    },
  );
});

test('scss: @error throws compile error with location & interpolated message (never emits raw CSS), and @function validates errors/recursion', () => {
  // Top-level @error
  assert.throws(
    () => compileScss(`$bad: 'ghost';\n@error "Unknown token: #{$bad}";\n.a { color: red; }`, 'top-err.scss'),
    (err) =>
      err instanceof Error &&
      /SCSS @error: Unknown token: ghost/.test(err.message) &&
      /top-err\.scss:2:1/.test(err.message),
  );

  // @error inside @function & @mixin & @keyframes
  assert.throws(
    () =>
      compileScss(
        `@function fail-if-bad($k) {\n  @if $k == 'nope' {\n    @error "Invalid key #{$k}";\n  }\n  @return $k;\n}\n.a { color: fail-if-bad('nope'); }`,
        'fn-err.scss',
      ),
    /SCSS @error: Invalid key nope in .*fn-err\.scss:3:5/,
  );

  assert.throws(
    () =>
      compileScss(
        `@keyframes boom {\n  @error "Keyframes error";\n}`,
        'kf-err.scss',
      ),
    /SCSS @error: Keyframes error in .*kf-err\.scss:2:3/,
  );

  // @function without @return throws
  assert.throws(
    () => compileScss(`@function empty-fn($x) { $y: $x; }\n.a { color: empty-fn(red); }`, 'no-ret.scss'),
    /finished without @return/i,
  );

  // @return outside @function throws
  assert.throws(
    () => compileScss(`.a { @return 10px; }`, 'top-ret.scss'),
    /@return is only allowed inside @function/i,
  );

  // Recursive @function hits maxDepth guard cleanly
  assert.throws(
    () => compileScss(`@function inf($x) { @return inf($x); }\n.a { color: inf(1); }`, 'inf-fn.scss', { maxDepth: 8 }),
    /maximum recursion depth/i,
  );

  // Malformed @function syntax throws SyntaxError
  assert.throws(
    () => compileScss(`@function broken($a { @return $a; }`, 'bad-fn.scss'),
    (err) => err instanceof SyntaxError && /Unclosed '\(' in @function/i.test(err.message),
  );
  assert.throws(
    () => compileScss(`@function no-parens { @return 1; }`, 'no-parens-fn.scss'),
    (err) => err instanceof SyntaxError && /Missing '\(' in @function/i.test(err.message),
  );
});

test('scss: built-in sass:map module (has-key, get, merge, deep-merge, set, keys, values, remove) + resolve-fantasy-ui rf-theme() parity', async () => {
  // 1. Direct sass:map operations (default namespace, custom alias, `as *`, nested maps, keyword args)
  const mapSrc = `
@use 'sass:map';
@use 'sass:map' as m;

$base: (
  'primary': #d4a246,
  'surface': #0a0809,
  'font': "'Pirata One', Georgia, serif",
  'nested': (
    'bright': #f4ca6c,
    'deep': #a8561f,
  ),
);

$override: (
  'surface': #130f10,
  'danger': #e4544c,
);

$merged: map.merge($base, $override);
$deep: map.deep-merge($base, ('nested': ('bright': #fff3cf, 'extra': #ff8c32)));
$with-set: map.set($override, 'ok', #6bcb85);
$trimmed: map.remove($merged, 'surface', 'nested');

.map-demo {
  color: map.get($merged, 'primary');
  background: m.get($map: $merged, $key: 'surface');
  border-color: map.get($merged, 'danger');
  font-family: map.get($base, 'font');
  outline-color: map.get($base, 'nested', 'bright');
  caret-color: map.get($deep, 'nested', 'bright');
  accent-color: map.get($deep, 'nested', 'extra');
  fill: map.get($deep, 'nested', 'deep');
  stroke: map.get($with-set, 'ok');

  @if map.has-key($base, 'primary') and map.has-key($base, primary) and map.has-key($base, 'nested', 'deep') {
    --has-keys: ok;
  }
  @if not map.has-key($trimmed, 'surface') and not map.has-key($base, 'nope') and map.get($base, 'nope') == null {
    --removed-and-missing: ok;
  }
  @if not map.has-key((), 'anything') and map.get((), 'anything') == null {
    --empty-map: ok;
  }
}

.keys-list {
  @each $k in map.keys($override) {
    --k-#{$k}: 1;
  }
}

.vals-list {
  @each $v in map.values(('a': 4px, 'b': 8px)) {
    margin: $v;
  }
}
`;
  const { css: mapCss, dependencies: mapDeps } = compileScss(mapSrc, 'map-ops.scss');
  assert.deepEqual(mapDeps, [], 'Built-in sass:map must not add filesystem dependencies');
  assert.match(mapCss, /color:\s*#d4a246;/);
  assert.match(mapCss, /background:\s*#130f10;/);
  assert.match(mapCss, /border-color:\s*#e4544c;/);
  assert.match(mapCss, /font-family:\s*"'Pirata One', Georgia, serif";/);
  assert.match(mapCss, /outline-color:\s*#f4ca6c;/);
  assert.match(mapCss, /caret-color:\s*#fff3cf;/);
  assert.match(mapCss, /accent-color:\s*#ff8c32;/);
  assert.match(mapCss, /fill:\s*#a8561f;/);
  assert.match(mapCss, /stroke:\s*#6bcb85;/);
  assert.match(mapCss, /--has-keys:\s*ok;/);
  assert.match(mapCss, /--removed-and-missing:\s*ok;/);
  assert.match(mapCss, /--empty-map:\s*ok;/);
  assert.match(mapCss, /--k-surface:\s*1;/);
  assert.match(mapCss, /--k-danger:\s*1;/);
  assert.match(mapCss, /margin:\s*4px;[\s\S]*?margin:\s*8px;/);

  // Unsupported built-in sass:* throws clear error
  assert.throws(
    () => compileScss(`@use 'sass:unknown';`, 'bad-builtin.scss'),
    /Unsupported built-in Sass module "sass:unknown"/i,
  );

  // 2. End-to-end resolve-fantasy-ui `_theme.scss` + `_all.scss` + `styles.scss` pattern
  await withTempProject(
    {
      'libs/resolve-fantasy-ui/styles/_theme.scss': `
@use 'sass:map';

$rf-tokens: (
  'font-display': "'Pirata One', Georgia, serif",
  'bg-canvas': #0a0809,
  'text-primary': #efe6d5,
  'border-warm': #755b38,
  'accent-gold-bright': #f4ca6c,
  'spacing-sm': 0.5rem,
);

@function rf-theme($token) {
  @if not map.has-key($rf-tokens, $token) {
    @error "Unknown resolve-fantasy-ui token: #{$token}";
  }
  @return var(--rf-#{$token}, map.get($rf-tokens, $token));
}

@mixin rf-install-theme() {
  :root {
    @each $key, $value in $rf-tokens {
      --rf-#{$key}: #{$value};
    }
  }
}

@mixin rf-install-component() {
  @content;
}
`,
      'libs/resolve-fantasy-ui/styles/_all.scss': `
@use './theme' as *;
@include rf-install-theme();
@include rf-install-component() {
  .rf-btn {
    --rf-btn-border: #{rf-theme('border-warm')};
    color: rf-theme('text-primary');
    background: linear-gradient(
      110deg,
      transparent 30%,
      color-mix(in srgb, #{rf-theme('accent-gold-bright')} 30%, transparent) 50%,
      transparent 70%
    );
  }
}
`,
      'apps/website/styles.scss': `
@use '@projectl/fantasy-ui/styles/theme' as *;
@use '@projectl/fantasy-ui/styles/all';

.hero {
  background-color: rf-theme('bg-canvas');
  padding: rf-theme('spacing-sm');
  font-family: rf-theme('font-display');
}
`,
      'apps/website/bad.scss': `
@use '@projectl/fantasy-ui/styles/theme' as *;
.broken { color: rf-theme('nonexistent-token'); }
`,
    },
    (dir) => {
      const aliases = {
        '@projectl/fantasy-ui/': path.join(dir, 'libs', 'resolve-fantasy-ui'),
        '@projectl/fantasy-ui': path.join(dir, 'libs', 'resolve-fantasy-ui'),
      };
      const entry = path.join(dir, 'apps', 'website', 'styles.scss');
      const { css, dependencies } = compileScss(fs.readFileSync(entry, 'utf8'), entry, {
        rootDir: dir,
        aliases,
      });

      assert.equal(dependencies.length, 2);
      assert.match(css, /:root\s*\{[\s\S]*?--rf-font-display:\s*'Pirata One', Georgia, serif;/);
      assert.match(css, /--rf-bg-canvas:\s*#0a0809;/);
      assert.match(css, /--rf-btn-border:\s*var\(--rf-border-warm, #755b38\);/);
      assert.match(css, /color:\s*var\(--rf-text-primary, #efe6d5\);/);
      assert.match(
        css,
        /color-mix\(in srgb, var\(--rf-accent-gold-bright, #f4ca6c\) 30%, transparent\)/,
      );
      assert.match(css, /\.hero\s*\{[\s\S]*?background-color:\s*var\(--rf-bg-canvas, #0a0809\);[\s\S]*?padding:\s*var\(--rf-spacing-sm, 0\.5rem\);/);
      assert.ok(!css.includes('rf-theme('), 'All rf-theme() calls must be evaluated');
      assert.ok(!css.includes('@error'), '@error must never leak into CSS');

      // Unknown token triggers @error compilation failure
      const badEntry = path.join(dir, 'apps', 'website', 'bad.scss');
      assert.throws(
        () => compileScss(fs.readFileSync(badEntry, 'utf8'), badEntry, { rootDir: dir, aliases }),
        /SCSS @error: Unknown resolve-fantasy-ui token: nonexistent-token/,
      );

      // Traversal through alias escaping aliased library MUST be blocked
      assert.throws(
        () =>
          compileScss(
            `@use '@projectl/fantasy-ui/../../apps/website/styles';`,
            entry,
            { rootDir: dir, aliases },
          ),
        /path traversal blocked/i,
      );
      assert.throws(
        () =>
          compileScss(
            `@use '@projectl/fantasy-ui/../../../outside/secret';`,
            entry,
            { rootDir: dir, aliases },
          ),
        /path traversal blocked/i,
      );
    },
  );
});
