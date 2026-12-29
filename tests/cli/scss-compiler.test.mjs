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

// ---------------------------------------------------------------------------
// 11. Security & Sass Parity Regressions (H-1, H-3, H-4, M-1, M-3, M-4, M-5, M-7, L-2, L-3)
// ---------------------------------------------------------------------------

test('scss (H-1): serializeSassMap wraps comma-containing values/keys, blocks key injection, and unwraps comma lists in CSS output', () => {
  const src = `
@use 'sass:map';

$stack: 'Inter', sans-serif;
$shadow: 0 1px 2px rgba(0, 0, 0, 0.1), 0 4px 12px rgba(0, 0, 0, 0.2);
$m: map.set((), 'font', $stack);
$m: map.set($m, 'shadow', $shadow);
$m: map.set($m, 'size', 16px);

$val: 'x', 'injected': 'pwned';
$inj: map.set(('a': 1), 'k', $val);

$base: ('a': 1, 'b': 2);
$m2: map.set($base, 'keys', map.keys($base));
$m3: map.set($base, 'vals', map.values($base));

$composite-key: a, b;
$m-key: map.set((), $composite-key, 24px);

.card {
  font-family: map.get($m, 'font');
  box-shadow: map.get($m, 'shadow');
  font-size: map.get($m, 'size');
  content: map.get($inj, 'injected');
  --inj-has-key: #{map.has-key($inj, 'injected')};
  --inj-a: #{map.get($inj, 'a')};
  --m2-a: #{map.get($m2, 'a')};
  --m2-b: #{map.get($m2, 'b')};
  --m3-a: #{map.get($m3, 'a')};
  --ck-val: #{map.get($m-key, $composite-key)};
  --font-interp: #{map.get($m, 'font')};
}
`;
  const { css } = compileScss(src, 'h1-map-serialization.scss');
  assert.match(css, /font-family:\s*'Inter', sans-serif;/);
  assert.doesNotMatch(css, /font-family:\s*\(/);
  assert.match(
    css,
    /box-shadow:\s*0 1px 2px rgba\(0, 0, 0, 0\.1\), 0 4px 12px rgba\(0, 0, 0, 0\.2\);/,
  );
  assert.match(css, /font-size:\s*16px;/);
  assert.doesNotMatch(css, /pwned/);
  assert.doesNotMatch(css, /content:/);
  assert.match(css, /--inj-has-key:\s*false;/);
  assert.match(css, /--inj-a:\s*1;/);
  assert.match(css, /--m2-a:\s*1;/);
  assert.match(css, /--m2-b:\s*2;/);
  assert.match(css, /--m3-a:\s*1;/);
  assert.match(css, /--ck-val:\s*24px;/);
  assert.match(css, /--font-interp:\s*'Inter', sans-serif;/);
});

test('scss (H-3): preserves () and map/list literals in comparisons & @if truthiness, and compares maps/lists structurally', () => {
  const src = `
@use 'sass:map';

$empty: ();
$m1: (
  'a': 1,
  'b': (
    'x': 1in,
    'y': 'hello',
  ),
);
$l: (1, 2);
$l-bare: 1, 2;

.check {
  @if $empty == () {
    --empty-eq: pass;
  }
  @if map.remove(('a': 1), 'a') == () {
    --removed-empty-eq: pass;
  }
  @if () {
    --empty-literal-truthy: pass;
  } @else {
    --empty-literal-truthy: fail;
  }
  @if $empty {
    --empty-var-truthy: pass;
  }
  @if $m1 == ('b': ('y': "hello", 'x': 96px), a: 1) {
    --map-struct-eq: pass;
  }
  @if $m1 == ('a': 1, 'b': 999) {
    --map-neq: fail;
  } @else {
    --map-neq: pass;
  }
  @if () == "()" or ('a': 1) == "('a': 1)" {
    --map-str-neq: fail;
  } @else {
    --map-str-neq: pass;
  }
  @if $l == (1, 2) and $l-bare == (1, 2) {
    --list-eq: pass;
  }
  @if $l == (1, 3) or $l == "1, 2" {
    --list-neq: fail;
  } @else {
    --list-neq: pass;
  }
  @if ($m1 == ('a': 1, 'b': ('x': 96px, 'y': 'hello'))) {
    --grouped-map-eq: pass;
  }
}
`;
  const { css } = compileScss(src, 'h3-map-equality.scss');
  assert.match(css, /--empty-eq:\s*pass;/);
  assert.match(css, /--removed-empty-eq:\s*pass;/);
  assert.match(css, /--empty-literal-truthy:\s*pass;/);
  assert.doesNotMatch(css, /--empty-literal-truthy:\s*fail/);
  assert.match(css, /--empty-var-truthy:\s*pass;/);
  assert.match(css, /--map-struct-eq:\s*pass;/);
  assert.match(css, /--map-neq:\s*pass;/);
  assert.doesNotMatch(css, /--map-neq:\s*fail/);
  assert.match(css, /--map-str-neq:\s*pass;/);
  assert.doesNotMatch(css, /--map-str-neq:\s*fail/);
  assert.match(css, /--list-eq:\s*pass;/);
  assert.match(css, /--list-neq:\s*pass;/);
  assert.doesNotMatch(css, /--list-neq:\s*fail/);
  assert.match(css, /--grouped-map-eq:\s*pass;/);
});

test('scss (H-4): evaluates boolean and comparison expressions in @function @return and $var assignments with Dart Sass semantics', () => {
  const src = `
@use 'sass:map';

@function is-dark($t) {
  @return $t == 'dark';
}

@function not-dark($t) {
  @return not ($t == 'dark');
}

@function is-missing($m, $k) {
  @return not map.has-key($m, $k);
}

@function either($a, $b) {
  @return $a or $b;
}

@function both($a, $b) {
  @return $a and $b;
}

@function safe-or($a) {
  @return $a or $never-defined;
}

$theme: 'light';
$is-dark: $theme == 'dark';
$is-light: $theme == 'light';
$gt: 10px > 20px;
$lte: 10px <= 10px;
$fallback: false or 'picked';
$kept: 'first' or $never-defined;
$gated-false: false and $never-defined;
$gated-true: true and 'yes';
$border: 1px solid red;

.check {
  border: $border;
  --is-dark-var: #{$is-dark};
  --is-light-var: #{$is-light};
  --gt: #{$gt};
  --lte: #{$lte};
  --fallback: #{$fallback};
  --kept: #{$kept};
  --gated-false: #{$gated-false};
  --gated-true: #{$gated-true};
  --either-fb: #{either(false, 'fb')};
  --either-first: #{either('first', 'fb')};
  --both-true: #{both(true, 'ok')};
  --both-false: #{both(false, 'ok')};
  --safe-or: #{safe-or('safe')};

  @if is-dark('light') {
    --fn-dark-light: fail;
  } @else {
    --fn-dark-light: pass;
  }
  @if is-dark('dark') {
    --fn-dark-dark: pass;
  }
  @if not-dark('dark') {
    --fn-not-dark: fail;
  } @else {
    --fn-not-dark: pass;
  }
  @if not-dark('light') {
    --fn-not-light: pass;
  }
  @if is-missing(('a': 1), 'z') and not is-missing(('a': 1), 'a') {
    --fn-missing: pass;
  }
  @if $is-dark {
    --var-branch: fail;
  } @else {
    --var-branch: pass;
  }
  @if $gt {
    --gt-branch: fail;
  } @else {
    --gt-branch: pass;
  }
}
`;
  const { css } = compileScss(src, 'h4-return-var-bool.scss');
  assert.match(css, /border:\s*1px solid red;/);
  assert.match(css, /--is-dark-var:\s*false;/);
  assert.match(css, /--is-light-var:\s*true;/);
  assert.match(css, /--gt:\s*false;/);
  assert.match(css, /--lte:\s*true;/);
  assert.match(css, /--fallback:\s*picked;/);
  assert.match(css, /--kept:\s*first;/);
  assert.match(css, /--gated-false:\s*false;/);
  assert.match(css, /--gated-true:\s*yes;/);
  assert.match(css, /--either-fb:\s*fb;/);
  assert.match(css, /--either-first:\s*first;/);
  assert.match(css, /--both-true:\s*ok;/);
  assert.match(css, /--both-false:\s*false;/);
  assert.match(css, /--safe-or:\s*safe;/);
  assert.match(css, /--fn-dark-light:\s*pass;/);
  assert.doesNotMatch(css, /--fn-dark-light:\s*fail/);
  assert.match(css, /--fn-dark-dark:\s*pass;/);
  assert.match(css, /--fn-not-dark:\s*pass;/);
  assert.doesNotMatch(css, /--fn-not-dark:\s*fail/);
  assert.match(css, /--fn-not-light:\s*pass;/);
  assert.match(css, /--fn-missing:\s*pass;/);
  assert.match(css, /--var-branch:\s*pass;/);
  assert.doesNotMatch(css, /--var-branch:\s*fail/);
  assert.match(css, /--gt-branch:\s*pass;/);
  assert.doesNotMatch(css, /--gt-branch:\s*fail/);
});

test('scss (M-1): throwScssError attaches structured file/line/column preventing message-text spoofing', () => {
  const entry = path.resolve('app-spoof.scss');
  assert.throws(
    () => compileScss(`$a: 1;\n\n  @error "see .secret/creds.json:1:1";\n`, entry),
    (err) => {
      assert.ok(err instanceof Error);
      assert.equal(/** @type {any} */ (err).file, entry);
      assert.equal(/** @type {any} */ (err).line, 3);
      assert.equal(/** @type {any} */ (err).column, 3);
      assert.match(err.message, /SCSS @error: see \.secret\/creds\.json:1:1/);
      return true;
    },
  );
});

test('scss (M-3): @use hides module-private members (_/-) and never transitively re-exports @use ... as * imports', async () => {
  await withTempProject(
    {
      '_base.scss': `
$base-gap: 8px;
@mixin base-box { gap: $base-gap; }
@function base-val() { @return 12px; }
`,
      '_mid.scss': `
@use './base' as *;
@use 'sass:map' as *;

$_priv-var: #111;
$-dash-priv: #222;
$pub-var: $base-gap;

@function _priv-fn() { @return $_priv-var; }
@function -dash-fn() { @return $-dash-priv; }
@function pub-fn() { @return _priv-fn(); }
@function use-base-fn() { @return base-val(); }

@mixin _priv-mixin { color: $_priv-var; }
@mixin -dash-mixin { background: $-dash-priv; }
@mixin pub-mixin {
  @include _priv-mixin;
  @include -dash-mixin;
  @include base-box;
}
`,
      'ok.scss': `
@use './mid' as m;
.ok {
  padding: m.$pub-var;
  border-color: m.pub-fn();
  margin: m.use-base-fn();
  @include m.pub-mixin;
}
`,
    },
    (dir) => {
      const okEntry = path.join(dir, 'ok.scss');
      const { css } = compileScss(fs.readFileSync(okEntry, 'utf8'), okEntry, { rootDir: dir });
      assert.match(css, /padding:\s*8px;/);
      assert.match(css, /border-color:\s*#111;/);
      assert.match(css, /margin:\s*12px;/);
      assert.match(css, /color:\s*#111;/);
      assert.match(css, /background:\s*#222;/);
      assert.match(css, /gap:\s*8px;/);

      const probe = (code) => compileScss(code, path.join(dir, 'probe.scss'), { rootDir: dir });

      // Private members blocked via namespace
      assert.throws(() => probe(`@use './mid' as m;\n.a { color: m.$_priv-var; }`), /private|undefined/i);
      assert.throws(() => probe(`@use './mid' as m;\n.a { color: m.$-dash-priv; }`), /private|undefined/i);
      assert.throws(() => probe(`@use './mid' as m;\n.a { color: m._priv-fn(); }`), /private|undefined/i);
      assert.throws(() => probe(`@use './mid' as m;\n.a { color: m.-dash-fn(); }`), /private|undefined/i);
      assert.throws(() => probe(`@use './mid' as m;\n.a { @include m._priv-mixin; }`), /private|undefined/i);
      assert.throws(() => probe(`@use './mid' as m;\n.a { @include m.-dash-mixin; }`), /private|undefined/i);

      // Private members blocked via `as *`
      assert.throws(() => probe(`@use './mid' as *;\n.a { color: $_priv-var; }`), /Undefined SCSS variable/i);
      assert.throws(() => probe(`@use './mid' as *;\n.a { color: $-dash-priv; }`), /Undefined SCSS variable/i);
      assert.throws(() => probe(`@use './mid' as *;\n.a { @include -dash-mixin; }`), /Undefined SCSS mixin/i);

      // Transitive `@use ... as *` members NOT re-exported (both user and sass:map)
      assert.throws(() => probe(`@use './mid' as m;\n.a { gap: m.$base-gap; }`), /Undefined SCSS variable/i);
      assert.throws(() => probe(`@use './mid' as m;\n.a { @include m.base-box; }`), /Undefined SCSS mixin/i);
      assert.throws(() => probe(`@use './mid' as m;\n.a { width: m.base-val(); }`), /Undefined SCSS function/i);
      assert.throws(() => probe(`@use './mid' as m;\n.a { color: m.get(('a': red), 'a'); }`), /Undefined SCSS function/i);
      assert.throws(() => probe(`@use './mid' as *;\n.a { gap: $base-gap; }`), /Undefined SCSS variable/i);
      assert.throws(() => probe(`@use './mid' as *;\n.a { @include base-box; }`), /Undefined SCSS mixin/i);
    },
  );
});

test('scss (M-4): control flow inside @function/@mixin/rules cannot mutate global root variables without !global', () => {
  const src = `
$global-color: red;
$explicit-global: orange;

@function try-mutate-fn() {
  $local: 1px;
  @if true {
    $global-color: blue;
    $local: 4px;
  }
  @return $local;
}

@mixin try-mutate-mixin() {
  @each $c in green {
    $global-color: $c;
  }
}

.rule-scope {
  @for $i from 1 through 2 {
    $global-color: purple;
  }
  @if true {
    $explicit-global: teal !global;
  }
  --fn-local: #{try-mutate-fn()};
  @include try-mutate-mixin();
  color: $global-color;
}

.after {
  color: $global-color;
  border-color: $explicit-global;
}
`;
  const { css } = compileScss(src, 'm4-scope-mutation.scss');
  assert.match(css, /\.rule-scope\s*\{[\s\S]*?--fn-local:\s*4px;[\s\S]*?color:\s*red;/);
  assert.match(css, /\.after\s*\{\s*color:\s*red;\s*border-color:\s*teal;\s*\}/);
});

test('scss (M-5): enforces maxDepth cleanly (never RangeError) across nested #{...}, evalBoolExpr, map.deep-merge, and map.set', () => {
  const assertCleanDepthError = (fn) => {
    assert.throws(fn, (err) => {
      assert.ok(err instanceof Error);
      assert.ok(!(err instanceof RangeError), `Expected clean depth Error, got RangeError: ${err.message}`);
      assert.match(err.message, /maximum recursion depth/i);
      return true;
    });
  };

  // 1. Deeply nested `#{#{...}}`
  const deepInterp = `.a { content: ${'#{'.repeat(25)}1${'}'.repeat(25)}; }`;
  assertCleanDepthError(() => compileScss(deepInterp, 'deep-interp.scss', { maxDepth: 10 }));

  // 2. Deeply nested `evalBoolExpr` (`not not ... true`)
  const deepNot = `@if ${'not '.repeat(25)}true { .a { color: red; } }`;
  assertCleanDepthError(() => compileScss(deepNot, 'deep-not.scss', { maxDepth: 10 }));

  // 3. Deeply nested `map.deep-merge`
  const makeNestedMap = (leaf, depth) => {
    let m = leaf;
    for (let i = 0; i < depth; i++) m = `('a': ${m})`;
    return m;
  };
  const deepMergeSrc = `
@use 'sass:map';
$m1: ${makeNestedMap('1', 20)};
$m2: ${makeNestedMap('2', 20)};
$res: map.deep-merge($m1, $m2);
`;
  assertCleanDepthError(() => compileScss(deepMergeSrc, 'deep-merge.scss', { maxDepth: 10 }));

  // 4. Deeply nested `map.set`
  const deepKeys = Array.from({ length: 20 }, (_, i) => `'k${i}'`).join(', ');
  const deepSetSrc = `
@use 'sass:map';
$res: map.set((), ${deepKeys}, 'leaf');
`;
  assertCleanDepthError(() => compileScss(deepSetSrc, 'deep-set.scss', { maxDepth: 10 }));
});

test('scss (M-7): null omission & interpolation, unary not precedence, url(fn()), and same-quote strings inside #{...}', async () => {
  await withTempProject(
    {
      '_assets.scss': `
@function img($name) {
  @return "/static/#{$name}";
}
`,
      'main.scss': `
@use 'sass:map';
@use './assets' as assets;

@function id($v) {
  @return $v;
}

@function asset-path($name) {
  @return "/cdn/#{$name}";
}

$nothing: null;
$m: ('present': red);

.null-only {
  color: null;
  border-color: $nothing;
  outline-color: map.get($m, 'missing');
}

.semantics {
  color: map.get($m, 'present');
  background-color: $nothing;
  --empty-interp: #{null};
  --literal-null: null;
  content: "a-#{null}-b";
  --quoted-null: #{"null"};
  border-#{null}width: 2px;

  // Unary not binds tighter than comparisons
  @if not 1 == 2 {
    --not-prec-1: fail;
  } @else {
    --not-prec-1: pass;
  }
  @if not false == null {
    --not-prec-2: fail;
  } @else {
    --not-prec-2: pass;
  }
  @if not 1 == false and not false == true and not (1 == 2) {
    --not-prec-3: pass;
  }

  // url(fn()) without $ + plain URLs untouched
  background-image: url(asset-path('hero.png'));
  mask-image: url(assets.img('logo.svg'));
  list-style-image: url(https://example.com/a.png);
  cursor: url(/img/foo.svg), auto;

  // Same-quote strings inside #{...}
  --same-dq: "hi #{id("world")}";
  --same-sq: 'hi #{id('world')}';
  --nested-dq: "a #{id("b #{id("c")}")}";
}

@keyframes fade {
  from {
    opacity: null;
    transform: translateY(0);
  }
}
`,
    },
    (dir) => {
      const entry = path.join(dir, 'main.scss');
      const { css } = compileScss(fs.readFileSync(entry, 'utf8'), entry, { rootDir: dir });

      // null declarations & null-only rule omitted; interpolation emits empty
      assert.doesNotMatch(css, /\.null-only/);
      assert.doesNotMatch(css, /background-color:\s*null/);
      assert.doesNotMatch(css, /opacity:\s*null/);
      assert.match(css, /color:\s*red;/);
      assert.match(css, /--empty-interp:\s*;/);
      assert.match(css, /--literal-null:\s*null;/);
      assert.match(css, /content:\s*"a--b";/);
      assert.match(css, /--quoted-null:\s*null;/);
      assert.match(css, /border-width:\s*2px;/);
      assert.match(css, /transform:\s*translateY\(0\);/);

      // Unary not precedence
      assert.match(css, /--not-prec-1:\s*pass;/);
      assert.doesNotMatch(css, /--not-prec-1:\s*fail/);
      assert.match(css, /--not-prec-2:\s*pass;/);
      assert.doesNotMatch(css, /--not-prec-2:\s*fail/);
      assert.match(css, /--not-prec-3:\s*pass;/);

      // url(fn()) & plain URLs
      assert.match(css, /background-image:\s*url\("\/cdn\/hero\.png"\);/);
      assert.match(css, /mask-image:\s*url\("\/static\/logo\.svg"\);/);
      assert.match(css, /list-style-image:\s*url\(https:\/\/example\.com\/a\.png\);/);
      assert.match(css, /cursor:\s*url\(\/img\/foo\.svg\), auto;/);

      // Same-quote strings inside #{...}
      assert.match(css, /--same-dq:\s*"hi world";/);
      assert.match(css, /--same-sq:\s*'hi world';/);
      assert.match(css, /--nested-dq:\s*"a b c";/);
    },
  );
});

test('scss (L-2): reports true file line/column for @error and syntax errors inside preserved at-rule blocks', () => {
  const kfSrc = [
    '.a { color: red; }',
    '.b { color: blue; }',
    '.c { color: green; }',
    '.d { color: black; }',
    '@keyframes later {',
    '  from { opacity: 0; }',
    '  @error "boom on line 7";',
    '}',
  ].join('\n');

  assert.throws(
    () => compileScss(kfSrc, 'kf-offset.scss'),
    (err) => {
      assert.ok(err instanceof Error);
      assert.equal(/** @type {any} */ (err).line, 7);
      assert.equal(/** @type {any} */ (err).column, 3);
      assert.match(err.message, /kf-offset\.scss:7:3/);
      return true;
    },
  );

  const fontFaceSrc = [
    '/* line 1 */',
    '/* line 2 */',
    '/* line 3 */',
    '@font-face {',
    '  font-family: "Inter";',
    '  broken-decl-without-colon;',
    '}',
  ].join('\n');

  assert.throws(
    () => compileScss(fontFaceSrc, 'ff-offset.scss'),
    (err) => {
      assert.ok(err instanceof SyntaxError);
      assert.equal(/** @type {any} */ (err).line, 6);
      assert.match(err.message, /ff-offset\.scss:6:3/);
      return true;
    },
  );
});

test('scss (L-3): null-prototype unit map, unitless != unit equality, sticky scanning, and single-entry map.values()', () => {
  const src = `
@use 'sass:map';

.units {
  @if 10 == 10px {
    --unitless-eq: fail;
  } @else {
    --unitless-eq: pass;
  }
  @if 10 != 10px and 10px > 5 and 5 < 10px and 1in == 96px {
    --unit-rel: pass;
  }
  @if 10constructor == 10toString {
    --proto-unit: fail;
  } @else {
    --proto-unit: pass;
  }
}

@each $v in map.values(('border': 1px solid red)) {
  .single-val {
    border: $v;
  }
}

.direct-single-val {
  border: map.values(('border': 1px solid red));
}
`;
  const { css } = compileScss(src, 'l3-hardening.scss');
  assert.match(css, /--unitless-eq:\s*pass;/);
  assert.doesNotMatch(css, /--unitless-eq:\s*fail/);
  assert.match(css, /--unit-rel:\s*pass;/);
  assert.match(css, /--proto-unit:\s*pass;/);
  assert.doesNotMatch(css, /--proto-unit:\s*fail/);

  // Single-entry map.values(('border': 1px solid red)) MUST iterate once, not 3 times
  const singleRuleMatches = css.match(/\.single-val\s*\{/g) || [];
  assert.equal(singleRuleMatches.length, 1);
  assert.match(css, /\.single-val\s*\{\s*border:\s*1px solid red;\s*\}/);
  assert.match(css, /\.direct-single-val\s*\{\s*border:\s*1px solid red;\s*\}/);

  // Prototype property unit names in relational comparison throw Incompatible units cleanly
  assert.throws(
    () => compileScss(`@if 10constructor > 5toString { .x { color: red; } }`, 'proto-rel.scss'),
    /Incompatible units/i,
  );
});
