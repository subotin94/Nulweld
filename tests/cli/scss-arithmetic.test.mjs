import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { compileScss } from '../../packages/cli/scss-compiler.mjs';

/**
 * Compile `src` and return the CSS.
 * @param {string} src
 */
function css(src) {
  return compileScss(src, 'arith.scss').css;
}

/**
 * Compile a single declaration value inside `.t { v: <value> }` and return the emitted value.
 * @param {string} value
 * @param {string} [prelude]
 * @param {string} [prop]
 */
function val(value, prelude = '', prop = 'v') {
  const out = css(`${prelude}\n.t { ${prop}: ${value}; }`);
  const m = out.match(/\.t \{\n {2}[^:]+: ([\s\S]*);\n\}\n$/);
  assert.ok(m, `unexpected output: ${out}`);
  return m[1];
}

/**
 * Run `fn` while capturing `console.warn` output.
 * @param {() => void} fn
 * @returns {string[]}
 */
function captureWarnings(fn) {
  const original = console.warn;
  /** @type {string[]} */
  const lines = [];
  console.warn = (...args) => {
    lines.push(args.join(' '));
  };
  try {
    fn();
  } finally {
    console.warn = original;
  }
  return lines;
}

// ---------------------------------------------------------------------------
// A. Arithmetic is evaluated (was emitted verbatim)
// ---------------------------------------------------------------------------

test('scss arithmetic: `$i * 2px` inside @each is evaluated', () => {
  assert.equal(
    css('@each $i in 1,2,3 { .i#{$i} { w: $i * 2px } }'),
    '.i1 {\n  w: 2px;\n}\n.i2 {\n  w: 4px;\n}\n.i3 {\n  w: 6px;\n}\n',
  );
});

test('scss arithmetic: `@return $n*2` is evaluated', () => {
  assert.equal(css('@function dbl($n){@return $n*2} .x{w:dbl(4px)}'), '.x {\n  w: 8px;\n}\n');
  assert.equal(
    css('@function half($n) { @return $n / 2; } .x { w: half(10px); r: half(3); }'),
    '.x {\n  w: 5px;\n  r: 1.5;\n}\n',
  );
  // `/` always divides inside @return
  assert.equal(css('@function ratio() { @return 16 / 9; } .x { r: ratio(); }'), '.x {\n  r: 1.7777777778;\n}\n');
});

test('scss arithmetic: `#{$bp * 2}` inside an @media prelude is evaluated', () => {
  assert.equal(
    css('$bp: 300px; @media (max-width: #{$bp * 2}) { a { b: c } }'),
    '@media (max-width: 600px) {\n  a {\n    b: c;\n  }\n}\n',
  );
  // Bare `$var` expressions in a prelude are evaluated too
  assert.equal(
    css('$bp: 300px; @media (min-width: $bp + 1) { a { b: c } }'),
    '@media (min-width: 301px) {\n  a {\n    b: c;\n  }\n}\n',
  );
});

test('scss arithmetic: @for bounds are expressions (`through $n - 1`)', () => {
  assert.equal(
    css('$n: 3; @for $i from 1 through $n - 1 { .f#{$i} { a: b } }'),
    '.f1 {\n  a: b;\n}\n.f2 {\n  a: b;\n}\n',
  );
  assert.equal(
    css('$n: 2; @for $i from $n * 2 to $n * 2 + 2 { .g#{$i} { a: b } }'),
    '.g4 {\n  a: b;\n}\n.g5 {\n  a: b;\n}\n',
  );
});

test('scss arithmetic: `+` concatenates strings', () => {
  assert.equal(val('"x" + y'), '"xy"');
  assert.equal(val('$s + "b" + 1', '$s: "a";'), '"ab1"');
  assert.equal(val('$p + bar', '$p: foo;'), 'foobar');
});

test('scss arithmetic: operators, precedence, parentheses, unary minus', () => {
  const pre = '$a: 4px; $n: 3;';
  assert.equal(val('2 * 3px'), '6px');
  assert.equal(val('10px + 5px'), '15px');
  assert.equal(val('10px - 5px'), '5px');
  assert.equal(val('1px + 2px * 3'), '7px');
  assert.equal(val('(1px + 2px) * 3'), '9px');
  assert.equal(val('1px + (2px * 3)'), '7px');
  assert.equal(val('10 % 3'), '1');
  assert.equal(val('-7 % 3'), '2');
  assert.equal(val('$a*2', pre), '8px');
  assert.equal(val('$a/2', pre), '2px');
  assert.equal(val('$a / 2', pre), '2px');
  assert.equal(val('$a+1', pre), '5px');
  assert.equal(val('1+$a', pre), '5px');
  assert.equal(val('$a - 1', pre), '3px');
  assert.equal(val('$a % 3', pre), '1px');
  assert.equal(val('($a + 2) * $n', pre), '18px');
  assert.equal(val('2 * -$a', pre), '-8px');
  assert.equal(val('-($a + 1px)', pre), '-5px');
  assert.equal(val('1px - -2px'), '3px');
  assert.equal(val('$a * 2 !important', pre), '8px !important');
  assert.equal(val('1 / $n * 3', pre), '1');
  assert.equal(val('1 / $n', pre), '0.3333333333');
  assert.equal(val('1 / 2 * 100%', '$unused: 0;'), '50%');
  // Several values in one declaration, some arithmetic and some not
  assert.equal(val('$a * 2 solid, 0 $a + 1px red', pre), '8px solid, 0 5px red');
  // Arithmetic inside plain CSS function arguments
  assert.equal(val('translate($a * 2, -$a)', pre), 'translate(8px, -4px)');
  assert.equal(val('repeat($n + 1, minmax($a * 10, 1fr))', pre), 'repeat(4, minmax(40px, 1fr))');
});

test('scss arithmetic: `/` divides only in a clearly arithmetic context', () => {
  const pre = '$a: 10px; $b: 4;';
  // Operand is a variable or a function result
  assert.equal(val('$a / 2', pre), '5px');
  assert.equal(val('$a / $a', pre), '1');
  assert.equal(val('half($a) / 5', `${pre} @function half($x) { @return $x / 2; }`), '1px');
  // Grouping parentheses
  assert.equal(val('(10px / 2)'), '5px');
  assert.equal(val('(16 / 9)'), '1.7777777778');
  // Interpolation
  assert.equal(val('#{10px / 2}'), '5px');
  // Part of a larger arithmetic expression
  assert.equal(val('6 / 2 + 1'), '4');
  // Plain literal slashes stay verbatim
  assert.equal(val('10px / 2'), '10px / 2');
  assert.equal(val('12px/1.5'), '12px/1.5');
  // Slash-separated properties & colour functions keep `/` even with variables
  assert.equal(val('$b / $b', pre, 'grid-area'), '4 / 4');
  assert.equal(val('$a/1.5 serif', pre, 'font'), '10px/1.5 serif');
  assert.equal(val('$b / $b', pre, 'aspect-ratio'), '4 / 4');
  assert.equal(val('rgb(0 0 0 / $b)', pre), 'rgb(0 0 0 / 4)');
  // ...unless parenthesized
  assert.equal(val('($b / 2) / $b', pre, 'grid-area'), '2 / 4');
  // Interpolated operands are strings, so `#{$a}/#{$b}` is the escape hatch
  assert.equal(val('#{$a}/#{$b}', pre), '10px/4');
  // A non-numeric operand keeps the slash
  assert.equal(val('$b / span 2', pre, 'x'), '4 / span 2');
  // A literal slash stored in a variable prints verbatim but acts as the quotient in arithmetic
  assert.equal(val('$r serif', '$r: 12px/1.5;', 'font'), '12px/1.5 serif');
  assert.equal(val('$r * 2', '$r: 12px/1.5;'), '16px');
  assert.equal(val('$q', '$q: 16 / 9;', 'aspect-ratio'), '16 / 9');
  assert.equal(val('$q + 1', '$q: 16 / 9;'), '2.7777777778');
  assert.equal(val('twice(1/4)', '@function twice($x) { @return $x * 2; }'), '0.5');
});

test('scss arithmetic: units follow Dart Sass for the common cases', () => {
  assert.equal(val('2 * 3px'), '6px');
  assert.equal(val('3px * 2'), '6px');
  assert.equal(val('10px + 5'), '15px');
  assert.equal(val('$a / 2', '$a: 10px;'), '5px');
  assert.equal(val('$a / 2px', '$a: 10px;'), '5');
  assert.equal(val('1in + 96px'), '2in');
  assert.equal(val('1s - 500ms'), '0.5s');
  assert.equal(val('$a * 1.5', '$a: 1rem;'), '1.5rem');
  assert.equal(val('$a * 100%', '$a: 0.25;'), '25%');
});

test('scss arithmetic: incompatible units and invalid operations throw clear located errors', () => {
  assert.throws(
    () => css('$a: 10px;\n.a {\n  w: $a + 1rem;\n}'),
    (/** @type {any} */ err) => {
      assert.match(err.message, /Incompatible units "px" and "rem" in SCSS expression "10px \+ 1rem"/);
      assert.match(err.message, /arith\.scss:3:3/);
      assert.equal(err.line, 3);
      assert.equal(err.column, 3);
      assert.ok(String(err.file).endsWith('arith.scss'));
      return true;
    },
  );
  assert.throws(() => css('.a { w: 10px + 5%; }'), /Incompatible units "px" and "%"/);
  assert.throws(() => css('.a { w: 10px * 2px; }'), /Cannot multiply two values with units/);
  assert.throws(() => css('$z: 0; .a { w: 10px / $z; }'), /Division by zero/);
  assert.throws(() => css('$n: 2px; .a { w: 10 / $n; }'), /Cannot divide a unitless number/);
  assert.throws(
    () => css('$a: var(--x); .a { w: $a * 2; }'),
    /Cannot apply "\*" to non-numeric value "var\(--x\)".*use calc\(\)/,
  );
  assert.throws(() => css('$a: var(--x); .a { w: $a + 2px; }'), /Cannot apply "\+" to non-numeric value/);
});

test('scss arithmetic: evaluated in variable assignments, call arguments and conditions', () => {
  assert.equal(
    css('$a: 4px; $b: $a * 2; $c: $b + 1px; .x { w: $c; }'),
    '.x {\n  w: 9px;\n}\n',
  );
  assert.equal(
    css('@mixin box($w) { width: $w; } $u: 8px; .x { @include box($u * 3); }'),
    '.x {\n  width: 24px;\n}\n',
  );
  assert.equal(
    css('@function id($v) { @return $v; } $u: 8px; .x { w: id($u / 2); h: id($v: $u + 2px); }'),
    '.x {\n  w: 4px;\n  h: 10px;\n}\n',
  );
  assert.equal(
    css('$n: 3; .x { @if $n + 1 > 3 { a: yes; } @else { a: no; } @if $n * 2 == 6 { b: yes; } }'),
    '.x {\n  a: yes;\n  b: yes;\n}\n',
  );
  assert.equal(
    css('$n: 3; .x { @if $n - 3 > 0 { a: yes; } @else if $n % 2 == 1 { a: odd; } @else { a: no; } }'),
    '.x {\n  a: odd;\n}\n',
  );
  // Map values
  assert.equal(
    css("@use 'sass:map'; $u: 4px; $m: (sm: $u * 2, lg: $u * 4); .x { a: map.get($m, sm); b: map.get($m, lg) + 1px; }"),
    '.x {\n  a: 8px;\n  b: 17px;\n}\n',
  );
  // Selector / property interpolation
  assert.equal(css('$i: 2; .col-#{$i * 2} { order: #{$i - 1}; }'), '.col-4 {\n  order: 1;\n}\n');
});

// ---------------------------------------------------------------------------
// Plain CSS that merely contains `- / * +` must stay byte-identical
// ---------------------------------------------------------------------------

test('scss arithmetic: plain CSS containing `- / * +` is emitted verbatim', () => {
  const verbatim = [
    ['width', 'calc(100% - 2px)'],
    ['width', 'calc(100% - (2 * 1px + 3px) / 2)'],
    ['margin', '-1px -2px'],
    ['margin', '0 auto -1px'],
    ['grid-template-columns', 'repeat(2, 1fr)'],
    ['grid-template-columns', '[full-start] minmax(1rem, 1fr) [content-start] 2fr'],
    ['font', 'italic 12px/1.5 a-b'],
    ['font', '12px/normal "Segoe UI", sans-serif'],
    ['content', '"a + b"'],
    ['content', '"1 * 2 / 3 - 4"'],
    ['background', 'url(a-b/c.png)'],
    ['background', 'url("a-b/c.png") center / cover no-repeat'],
    ['background-image', 'url(https://example.com/a/b-c.png?x=1+2)'],
    ['aspect-ratio', '16 / 9'],
    ['aspect-ratio', '16/9'],
    ['grid-area', '1 / 2'],
    ['grid-area', '1 / 2 / 3 / 4'],
    ['grid-row', '1 / -1'],
    ['grid-column', 'span 2 / 3'],
    ['border-radius', '10px / 20px'],
    ['width', 'min(100% - 2rem, 60ch)'],
    ['width', 'max(10px * 2, 5vw + 1rem)'],
    ['font-size', 'clamp(1rem, 2vw + 1rem, 3rem)'],
    ['width', 'var(--w, 1 + 2)'],
    ['color', 'rgb(0 0 0 / 50%)'],
    ['color', 'hsl(210deg 50% 40% / 0.5)'],
    ['color', 'color-mix(in srgb, red 40%, transparent)'],
    ['transform', 'translate(-50%, -50%) rotate(-45deg)'],
    ['transition', 'all .2s cubic-bezier(.4, 0, .2, 1)'],
    ['unicode-range', 'U+0025-00FF, U+4??'],
    ['font-family', '-apple-system, BlinkMacSystemFont, "Segoe UI"'],
    ['filter', 'invert(1) saturate(2) drop-shadow(0 0 2px rgb(0 0 0 / 50%))'],
    ['width', 'round(up, 10px * 2, 3px)'],
    ['inset', '-1px 0 auto'],
    ['animation', 'fade-in .3s ease-in-out -1s both'],
    ['z-index', '-1'],
    ['line-height', '1.5'],
  ];
  const src = `.t {\n${verbatim.map(([p, v]) => `  ${p}: ${v};`).join('\n')}\n}\n`;
  assert.equal(css(src), src);
});

test('scss arithmetic: custom properties are never evaluated (only `#{...}` inside them)', () => {
  assert.equal(
    css('$n: 2; .t { --x: 1 + 2; --y: $n * 2; --z: 10px / 2; --w: #{$n * 2}px; }'),
    '.t {\n  --x: 1 + 2;\n  --y: $n * 2;\n  --z: 10px / 2;\n  --w: 4px;\n}\n',
  );
});

test('scss arithmetic: calc() / min() / max() / clamp() / var() / url() contents only expand interpolation and variables', () => {
  const pre = '$g: 8px;';
  assert.equal(val('calc(100% - #{$g * 2})', pre), 'calc(100% - 16px)');
  assert.equal(val('calc(100% - $g * 2)', pre), 'calc(100% - 8px * 2)');
  assert.equal(val('min($g * 2, 10px)', pre), 'min(8px * 2, 10px)');
  assert.equal(val('max($g + 1px, 10px)', pre), 'max(8px + 1px, 10px)');
  assert.equal(val('clamp($g, 2vw + $g, $g * 4)', pre), 'clamp(8px, 2vw + 8px, 8px * 4)');
  assert.equal(val('var(--x, $g * 2)', pre), 'var(--x, 8px * 2)');
  assert.equal(val('url(img/#{$g}-a/b.png)', pre), 'url(img/8px-a/b.png)');
  assert.equal(val('url($base/a-b.png)', '$base: assets;'), 'url(assets/a-b.png)');
});

test('scss arithmetic: selectors with `+` / `*` / `>` combinators and :nth-child(2n + 1) are untouched', () => {
  const src =
    '.a + .b {\n  c: d;\n}\n' +
    '.a > * {\n  c: d;\n}\n' +
    '.a ~ .b * + * {\n  c: d;\n}\n' +
    'li:nth-child(2n + 1) {\n  c: d;\n}\n' +
    'li:nth-child(-n + 3):not(.x - .y) {\n  c: d;\n}\n' +
    'a-b, .c-d {\n  e-f: g-h i-j;\n}\n';
  assert.equal(css(src), src);
  assert.equal(css('.p { & + & { c: d; } > * { e: f; } }'), '.p + .p {\n  c: d;\n}\n.p > * {\n  e: f;\n}\n');
});

test('scss arithmetic: at-rule preludes without Sass variables are untouched', () => {
  const src =
    '@media (min-aspect-ratio: 16/9) and (min-width: 400px) {\n  a {\n    b: c;\n  }\n}\n' +
    '@supports (width: calc(1px * 2)) and selector(a + b) {\n  a {\n    b: c;\n  }\n}\n' +
    '@container card (width > 400px) {\n  a {\n    b: c;\n  }\n}\n' +
    '@scope (.a + .b) to (.c > *) {\n  a {\n    b: c;\n  }\n}\n';
  assert.equal(css(src), src);
});

test('scss arithmetic: hyphenated identifiers, negative lists and `$a -$b` lists are not subtraction', () => {
  const pre = '$a: 4px; $b: 2px;';
  assert.equal(val('a-b'), 'a-b');
  assert.equal(val('$a -$b', pre), '4px -2px');
  assert.equal(val('-$a -$b', pre), '-4px -2px');
  assert.equal(val('$a -1', pre), '4px -1');
  assert.equal(val('ease-in-out $a', pre), 'ease-in-out 4px');
  // Unary minus on a negative variable / parenthesized expression folds the sign (no `--4px`)
  assert.equal(val('-$a', pre), '-4px');
  assert.equal(val('-$n', '$n: -4px;'), '4px');
  assert.equal(val('0 -$n 1px', '$n: -4px;'), '0 4px 1px');
  assert.equal(val('-($a - 10px)', pre), '6px');
  assert.equal(val('translate(-$n, -$a)', `${pre} $n: -4px;`), 'translate(4px, -4px)');
});

// ---------------------------------------------------------------------------
// B. Unsupported constructs never leak into the CSS
// ---------------------------------------------------------------------------

test('scss: @while loops are evaluated', () => {
  assert.equal(
    css('$i: 3; @while $i > 0 { .w#{$i}{a:b} $i: $i - 1; }'),
    '.w3 {\n  a: b;\n}\n.w2 {\n  a: b;\n}\n.w1 {\n  a: b;\n}\n',
  );
  // Inside a rule (declarations), a @function and @keyframes
  assert.equal(
    css('.x { $i: 1; @while $i <= 2 { p-#{$i}: $i * 10px; $i: $i + 1; } }'),
    '.x {\n  p-1: 10px;\n  p-2: 20px;\n}\n',
  );
  assert.equal(
    css('@function pow2($n) { $r: 1; @while $n > 0 { $r: $r * 2; $n: $n - 1; } @return $r; } .x { w: pow2(5); }'),
    '.x {\n  w: 32;\n}\n',
  );
  assert.equal(
    css('@keyframes k { $i: 0; @while $i <= 100 { #{$i}% { opacity: $i / 100; } $i: $i + 50; } }'),
    '@keyframes k {\n  0% {\n    opacity: 0;\n  }\n  50% {\n    opacity: 0.5;\n  }\n  100% {\n    opacity: 1;\n  }\n}\n',
  );
  assert.doesNotMatch(css('$i: 1; @while $i < 3 { .a#{$i} { b: c } $i: $i + 1; }'), /@while/);
});

test('scss: runaway @while loops throw a clear located error', () => {
  assert.throws(
    () => css('$i: 1;\n@while $i > 0 {\n  $i: $i + 1;\n}'),
    (/** @type {any} */ err) => {
      assert.match(err.message, /@while loop exceeded 1000 iterations/);
      assert.match(err.message, /arith\.scss:2:1/);
      assert.equal(err.line, 2);
      return true;
    },
  );
});

test('scss: @debug / @warn print to stderr and never reach the CSS', () => {
  let out = '';
  const lines = captureWarnings(() => {
    out = css('$v: 2; @debug "x"; @warn "y #{$v * 2}"; .a { @debug $v + 1; b: c; }');
  });
  assert.equal(out, '.a {\n  b: c;\n}\n');
  assert.equal(lines.length, 3);
  assert.match(lines[0], /@debug: x \(.*arith\.scss:1:8\)/);
  assert.match(lines[1], /@warn: y 4/);
  assert.match(lines[2], /@debug: 3/);

  // Also allowed inside @function bodies
  const fnLines = captureWarnings(() => {
    out = css('@function f($x) { @warn "in f: #{$x}"; @return $x; } .a { b: f(1); }');
  });
  assert.equal(out, '.a {\n  b: 1;\n}\n');
  assert.equal(fnLines.length, 1);
  assert.match(fnLines[0], /@warn: in f: 1/);
});

test('scss: @elseif is accepted as an alias of @else if', () => {
  assert.equal(css('.a { @if false { b: 1 } @elseif true { b: 2 } }'), '.a {\n  b: 2;\n}\n');
  assert.equal(
    css('$n: 3; .a { @if $n == 1 { b: 1 } @elseif $n == 2 { b: 2 } @elseif $n == 3 { b: 3 } @else { b: 4 } }'),
    '.a {\n  b: 3;\n}\n',
  );
  assert.equal(css('.a { @if false { b: 1 } @elseif false { b: 2 } @else { b: 3 } }'), '.a {\n  b: 3;\n}\n');
  assert.throws(() => css('.a { @elseif true { b: 2 } }'), /@elseif without matching @if/);
});

test('scss: nested property blocks throw an "Unsupported" error', () => {
  assert.throws(
    () => css('.a {\n  font: { family: x; size: 1px }\n}'),
    (/** @type {any} */ err) => {
      assert.match(err.message, /Unsupported SCSS feature "nested properties"/);
      assert.match(err.message, /arith\.scss:2:3/);
      assert.equal(err.line, 2);
      assert.equal(err.column, 3);
      return true;
    },
  );
  assert.throws(() => css('.a { margin: 0 { top: 1px; } }'), /Unsupported SCSS feature "nested properties"/);
  // Pseudo-class selectors are still rules
  assert.equal(css('.a { b:hover { c: d; } &:not(.e) { f: g; } }'), '.a b:hover {\n  c: d;\n}\n.a:not(.e) {\n  f: g;\n}\n');
});

test('scss: too many / unknown arguments to a mixin or function throw', () => {
  assert.throws(
    () => css('@mixin m($a) { x: $a; }\n.a {\n  @include m(1, 2);\n}'),
    (/** @type {any} */ err) => {
      assert.match(err.message, /Too many arguments for @mixin "m": expected at most 1, got 2/);
      assert.match(err.message, /arith\.scss:3:3/);
      return true;
    },
  );
  assert.throws(
    () => css('@function f($a) { @return $a; } .a { w: f(1, 2); }'),
    /Too many arguments for @function "f": expected at most 1, got 2/,
  );
  assert.throws(() => css('@mixin m { x: y; } .a { @include m(1); }'), /Too many arguments for @mixin "m"/);
  assert.throws(
    () => css('@mixin m($a) { x: $a; } .a { @include m($b: 1); }'),
    /No argument named "\$b" for @mixin "m"/,
  );
  // Rest parameters still accept any number of arguments
  assert.equal(css('@mixin m($a, $rest...) { x: $a; y: $rest; } .a { @include m(1, 2, 3); }'), '.a {\n  x: 1;\n  y: 2, 3;\n}\n');
});

test('scss: rest-spread into a call (`map.get($t, $path...)`) is expanded', () => {
  assert.equal(
    css(
      "@use 'sass:map'; $t: (a: (b: 1px, c: 2px)); @function g($path...) { @return map.get($t, $path...); } .a { v: g(a, b); w: g(a, c); }",
    ),
    '.a {\n  v: 1px;\n  w: 2px;\n}\n',
  );
  assert.equal(
    css('@mixin inner($a, $b) { x: $a; y: $b; } @mixin outer($args...) { @include inner($args...); } .a { @include outer(1, 2); }'),
    '.a {\n  x: 1;\n  y: 2;\n}\n',
  );
  assert.equal(
    css('@function add($a, $b) { @return $a + $b; } $pair: 1px, 2px; .a { w: add($pair...); }'),
    '.a {\n  w: 3px;\n}\n',
  );
  assert.throws(
    () => css('@mixin m($a) { x: $a; } $kw: (a: 1); .a { @include m($kw...); }'),
    /Unsupported SCSS feature: spreading a map into keyword arguments/,
  );
});

test('scss: common Sass built-in functions are evaluated', () => {
  const pre = '$c: true; $l: 1px 2px 3px; $cl: (a, b, c);';
  assert.equal(val('if($c, a, b)', pre), 'a');
  assert.equal(val('if(not $c, a, b)', pre), 'b');
  assert.equal(val('if($n > 2, $n * 2px, 0)', '$n: 3;'), '6px');
  // The untaken branch is never evaluated
  assert.equal(val('if(true, ok, $undefined-var)'), 'ok');
  assert.equal(val('nth($l, 2)', pre), '2px');
  assert.equal(val('nth($l, -1)', pre), '3px');
  assert.equal(val('nth($cl, 3)', pre), 'c');
  assert.equal(val('length($l)', pre), '3');
  assert.equal(val('length($cl)', pre), '3');
  assert.equal(val('length(10px)'), '1');
  assert.equal(val('percentage(.5)'), '50%');
  assert.equal(val('percentage(1 / 3)'), '33.3333333333%');
  assert.equal(val('round(1.5px)'), '2px');
  assert.equal(val('round(2.4)'), '2');
  assert.equal(val('ceil(1.2px)'), '2px');
  assert.equal(val('floor(1.8)'), '1');
  assert.equal(val('abs(-2px)'), '2px');
  assert.equal(val('unit(1px)'), '"px"');
  assert.equal(val('unitless(1)'), 'true');
  assert.equal(val('unitless(1px)'), 'false');
  assert.equal(val('quote(a)'), '"a"');
  assert.equal(val('quote("a")'), '"a"');
  assert.equal(val('unquote("b")'), 'b');
  assert.equal(val('str-length("abc")'), '3');
  assert.equal(val('to-upper-case(ab)'), 'AB');
  assert.equal(val('to-lower-case("AB")'), '"ab"');
  // Built-ins compose with arithmetic
  assert.equal(val('nth($l, 2) * 2 + length($l) * 1px', pre), '7px');
  assert.throws(() => css('$l: 1 2; .a { b: nth($l, 3); }'), /nth\(\): invalid index 3/);
  assert.throws(() => css('.a { b: percentage(5px); }'), /percentage\(\): expected a unitless number/);
  // A user-defined @function with the same name wins
  assert.equal(css('@function length($x) { @return mine; } .a { b: length(1 2 3); }'), '.a {\n  b: mine;\n}\n');
  // Legacy global map functions alias the built-in `sass:map` module
  assert.equal(css('$m: (a: 1px); .a { b: map-get($m, a); c: map-has-key($m, z); }'), '.a {\n  b: 1px;\n  c: false;\n}\n');
});

test('scss: CSS functions that share a name with Sass built-ins pass through verbatim', () => {
  const src =
    '.t {\n' +
    '  filter: invert(1) saturate(150%) grayscale(1) opacity(50%);\n' +
    '  width: min(1px, 2px) max(1px, 2px);\n' +
    '  height: round(up, 1px, 2px) abs(var(--x)) round(var(--y));\n' +
    '  color: rgba(0, 0, 0, 0.5);\n' +
    '  background: if(style(--dark: 1): black; else: white);\n' +
    '}\n';
  assert.equal(css(src), src);
  assert.equal(val('rgba($c, 0.5)', '$c: #333;'), 'rgba(#333, 0.5)');
});

test('scss: unimplemented Sass-only built-in functions throw an "Unsupported" error', () => {
  for (const call of [
    'lighten(#333, 10%)',
    'darken(#333, 10%)',
    'saturate(#333, 10%)',
    'desaturate(#333, 10%)',
    'adjust-hue(#333, 10deg)',
    'mix(#000, #fff, 50%)',
    'transparentize(#333, 0.5)',
    'opacify(#333, 0.5)',
    'fade-in(#333, 0.5)',
    'fade-out(#333, 0.5)',
    'scale-color(#333, $lightness: 10%)',
    'adjust-color(#333, $red: 10)',
    'change-color(#333, $alpha: 0.5)',
    'complement(#333)',
    'append(1 2, 3)',
    'join(1 2, 3 4)',
    'index(1 2, 2)',
    'type-of(1px)',
    'str-slice("abc", 1, 2)',
  ]) {
    assert.throws(
      () => css(`.a { color: ${call}; }`),
      (/** @type {any} */ err) => {
        const name = call.slice(0, call.indexOf('('));
        assert.ok(
          err.message.includes(`Unsupported Sass built-in function "${name}()"`),
          `${call}: ${err.message}`,
        );
        assert.match(err.message, /arith\.scss:1:6/);
        assert.equal(err.line, 1);
        return true;
      },
      call,
    );
  }
  // ...including when nested inside other values or variable assignments
  assert.throws(() => css('$c: lighten(#333, 10%); .a { color: $c; }'), /Unsupported Sass built-in function "lighten\(\)"/);
  assert.throws(() => css('.a { border: 1px solid darken(red, 5%); }'), /Unsupported Sass built-in function "darken\(\)"/);
  // A user-defined function with the same name is fine
  assert.equal(
    css('@function lighten($c, $a) { @return color-mix(in srgb, $c, white $a); } .a { color: lighten(red, 10%); }'),
    '.a {\n  color: color-mix(in srgb, red, white 10%);\n}\n',
  );
});

test('scss arithmetic: errors inside @use partials report the partial file location', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nulweld-scss-arith-'));
  try {
    fs.writeFileSync(
      path.join(dir, '_tokens.scss'),
      '$gap: 8px;\n@mixin pad($n) {\n  padding: $gap * $n;\n  margin: $gap + 1em;\n}\n',
      'utf8',
    );
    const entry = path.join(dir, 'main.scss');
    const okSrc = "@use './tokens' as t;\n.a { width: t.$gap * 2; height: (t.$gap / 2); }\n";
    assert.equal(compileScss(okSrc, entry, { rootDir: dir }).css, '.a {\n  width: 16px;\n  height: 4px;\n}\n');
    assert.throws(
      () => compileScss("@use './tokens' as t;\n.a { @include t.pad(2); }\n", entry, { rootDir: dir }),
      (/** @type {any} */ err) => {
        assert.match(err.message, /Incompatible units "px" and "em"/);
        assert.match(err.message, /_tokens\.scss:4:3/);
        assert.ok(String(err.file).endsWith('_tokens.scss'));
        assert.equal(err.line, 4);
        return true;
      },
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
