import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { stripTypeScriptTypes } from 'node:module';
import { fileURLToPath } from 'node:url';

import { compileScss } from '../../packages/cli/scss-compiler.mjs';
import { compileTsx, transformJsx } from '../../packages/cli/tsx-compiler.mjs';
import { extractImportSpecifiers } from '../../packages/cli/lib/lexer.mjs';
import { minifyCss, minifyJs } from '../../packages/cli/lib/minify.mjs';
import { buildProject } from '../../packages/cli/lib/builder.mjs';
import { startDevServer } from '../../packages/cli/lib/dev-server.mjs';
import { buildProjectGraph, topoSortProjects } from '../../packages/cli/lib/graph.mjs';
import { checkWorkspaceBoundaries } from '../../packages/cli/lib/boundaries.mjs';
import { auditProject } from '../../packages/cli/lib/audit.mjs';
import { computeTaskHash } from '../../packages/cli/lib/cache.mjs';
import { computeAffectedProjects, getChangedFiles } from '../../packages/cli/lib/affected.mjs';
import { loadWorkspace } from '../../packages/cli/lib/workspace.mjs';

const tempDirs = [];
function makeTempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeFile(baseDir, rel, content) {
  const full = path.join(baseDir, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(
    full,
    typeof content === 'string' ? content : JSON.stringify(content, null, 2) + '\n',
    'utf8',
  );
  return full;
}

function sendRawHttp(port, requestLine, headers = {}) {
  return new Promise((resolve, reject) => {
    const sock = net.connect(port, '127.0.0.1', () => {
      const hdrLines = Object.entries(headers).map(([k, v]) => `${k}: ${v}`);
      sock.write(`${requestLine} HTTP/1.1\r\n${hdrLines.join('\r\n')}\r\nConnection: close\r\n\r\n`);
    });
    let raw = '';
    sock.on('data', (chunk) => {
      raw += chunk.toString('utf8');
    });
    sock.on('end', () => {
      const splitIdx = raw.indexOf('\r\n\r\n');
      const head = splitIdx === -1 ? raw : raw.slice(0, splitIdx);
      const body = splitIdx === -1 ? '' : raw.slice(splitIdx + 4);
      const statusLine = head.split('\r\n')[0] || '';
      const statusMatch = /^HTTP\/\d\.\d\s+(\d{3})/.exec(statusLine);
      resolve({
        status: statusMatch ? Number(statusMatch[1]) : 0,
        statusLine,
        head,
        body,
      });
    });
    sock.on('error', reject);
  });
}

after(() => {
  for (const dir of tempDirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {}
  }
});

// ============================================================================
// 1. Dart Sass upstream issues (sass/dart-sass)
// ============================================================================

describe('sass/dart-sass regressions — @media intersection, escaped \\& selectors, and url() comments/expressions', () => {
  // Upstream: sass/dart-sass#244 ("Nested negated media query behavior is wrong")
  // Upstream: sass/dart-sass#1402 ("A nested @media query can cause an outer query to be split unnecessarily")
  it('intersects nested @media queries into valid CSS without placing media types after `and` or inverting `not`', () => {
    // Feature-only outer + media-type inner -> media type MUST come first
    const r1 = compileScss(
      '@media (min-width: 600px) { @media screen and (max-width: 900px) { .a { color: red; } } }',
    ).css.trim();
    assert.equal(
      r1,
      '@media screen and (min-width: 600px) and (max-width: 900px) {\n  .a {\n    color: red;\n  }\n}',
    );

    // Duplicate media type `screen` + `screen` -> deduplicated (no `screen and screen`)
    const r2 = compileScss(
      '@media screen { @media screen and (min-width: 600px) { .a { color: red; } } }',
    ).css.trim();
    assert.equal(r2, '@media screen and (min-width: 600px) {\n  .a {\n    color: red;\n  }\n}');

    // `screen` intersected with `all` -> `screen`; `screen` intersected with `only screen` -> `only screen`
    const r3 = compileScss(
      '@media screen { @media all and (min-width: 600px) { .a { color: red; } } }',
    ).css.trim();
    assert.equal(r3, '@media screen and (min-width: 600px) {\n  .a {\n    color: red;\n  }\n}');

    const r4 = compileScss(
      '@media screen and (min-width: 600px) { @media only screen and (max-width: 900px) { .a { color: red; } } }',
    ).css.trim();
    assert.equal(
      r4,
      '@media only screen and (min-width: 600px) and (max-width: 900px) {\n  .a {\n    color: red;\n  }\n}',
    );

    // Disjoint media types (`screen` ∩ `print` and `not screen` ∩ `screen`) emit no dead CSS
    const rDisjoint = compileScss('@media screen { @media print { .a { color: red; } } }').css.trim();
    assert.equal(rDisjoint, '');

    const rNegDisjoint = compileScss('@media not screen { @media screen { .a { color: red; } } }').css.trim();
    assert.equal(rNegDisjoint, '');

    // `not print` ∩ `screen and (min-width: 600px)` simplifies to `screen and (min-width: 600px)`
    const rNegPos = compileScss(
      '@media not print { @media screen and (min-width: 600px) { .a { color: red; } } }',
    ).css.trim();
    assert.equal(rNegPos, '@media screen and (min-width: 600px) {\n  .a {\n    color: red;\n  }\n}');

    // sass/dart-sass#244: `not print` + `(min-width: 600px)` MUST NOT emit `not print and (min-width: 600px)`
    // (which means `not (print and (min-width: 600px))`); keep cleanly nested instead.
    const r244 = compileScss(
      '.block { @media not print { @media (min-width: 600px) { color: green; } } }',
    ).css.trim();
    assert.ok(!r244.includes('not print and (min-width: 600px)'), `Must not invert negation scope: ${r244}`);
    assert.equal(
      r244,
      '@media not print {\n  @media (min-width: 600px) {\n    .block {\n      color: green;\n    }\n  }\n}',
    );

    // Level 4 `or` query stays nested instead of corrupting boolean precedence with `and`
    const rOr = compileScss(
      '@media (width > 600px) or (height > 600px) { @media (hover: hover) { .a { color: blue; } } }',
    ).css.trim();
    assert.ok(!rOr.includes('or (height > 600px) and (hover: hover)'));
    assert.match(rOr, /@media \(width > 600px\) or \(height > 600px\)\s*\{\s*@media \(hover: hover\)/);

    // Level 4 `not (color)` stays nested instead of emitting invalid `screen and not (color)`
    const rLevel4Not = compileScss(
      '@media screen { @media not (color) { .a { color: gray; } } }',
    ).css.trim();
    assert.ok(!rLevel4Not.includes('screen and not (color)'), `Invalid Level 4 merge: ${rLevel4Not}`);
    assert.equal(
      rLevel4Not,
      '@media screen {\n  @media not (color) {\n    .a {\n      color: gray;\n    }\n  }\n}',
    );

    // `not all` ∩ `(min-width: 600px)` is unconditionally empty
    const rNotAll = compileScss('@media not all { @media (min-width: 600px) { .a { color: red; } } }').css.trim();
    assert.equal(rNotAll, '');
  });

  // Upstream: sass/dart-sass#1855 ("Crash when selector ends with escaped backslash and no whitespace")
  // Upstream: sass/dart-sass#1710 ("Selectors get destroyed by space removal")
  it('preserves backslash-escaped \\& inside nested selectors without substituting parent selector', () => {
    const css = compileScss('.card { .w-1\\/2\\&x { width: 50%; } &--a\\&b { color: red; } }').css.trim();
    assert.equal(
      css,
      '.card .w-1\\/2\\&x {\n  width: 50%;\n}\n.card--a\\&b {\n  color: red;\n}',
    );
  });

  // Upstream: sass/dart-sass#2263 ("Silent comments are incorrectly preserved in at-rule values")
  // Upstream: sass/dart-sass#1399 ("Dead code in `url(...)` parsing")
  it('strips comments inside quoted url(...) and evaluates Sass string concatenation inside url(...) safely', () => {
    const cssQuoted = compileScss(`
      .a {
        background: url("https://example.com/a.png" // silent comment
        );
        mask-image: url("https://example.com/b.png" /* block comment */);
      }
    `).css.trim();
    assert.ok(!cssQuoted.includes('// silent comment'), `Silent comment leaked: ${cssQuoted}`);
    assert.ok(!cssQuoted.includes('/* block comment */'), `Block comment leaked: ${cssQuoted}`);
    assert.ok(cssQuoted.includes('url("https://example.com/a.png"'), `Expected URL preserved: ${cssQuoted}`);
    assert.ok(cssQuoted.includes('url("https://example.com/b.png"'), `Expected URL preserved: ${cssQuoted}`);

    const cssExpr = compileScss(`
      $dir: "/img";
      $name: "logo";
      .b {
        background: url($dir + "/icon(1).png");
        border-image: url("/assets/" + $name + ".svg");
        list-style-image: url(/img/bob\\'s.png);
      }
    `).css.trim();
    assert.ok(cssExpr.includes('background: url("/img/icon(1).png");'), `Got: ${cssExpr}`);
    assert.ok(cssExpr.includes('border-image: url("/assets/logo.svg");'), `Got: ${cssExpr}`);
    assert.ok(cssExpr.includes("list-style-image: url(/img/bob\\'s.png);"), `Got: ${cssExpr}`);
  });
});

// ============================================================================
// 2. esbuild upstream issues (evanw/esbuild) — TSX, Lexer, JS & CSS Minifier
// ============================================================================

describe('evanw/esbuild regressions — TSX generic arrows, variance modifiers, inline type imports, LineTerminators, and SVG data URLs', () => {
  // Upstream: evanw/esbuild#265 ("TSX Loader fails to parse Generics for Arrow Functions")
  // Upstream: evanw/esbuild#2363 ("esbuild mistakes typescript generic type for JSX")
  it('compiles generic arrow functions with JSX elements/fragments in default parameter values', () => {
    const src = `
      export const List = <T,>(items: T[], empty = <span>No items</span>, sep = <> / </>) => (
        <div>{items.length > 0 ? items : empty}{sep}</div>
      );
      export const Check = <T,>(x: number, ok = (x < /foo/.source.length)) => <span>{String(ok)}</span>;
    `;
    const js = compileTsx(src, 'list.tsx');
    assert.ok(js.includes('h("span", null, "No items")'), `JSX default param not transformed: ${js}`);
    assert.ok(js.includes('h(Fragment, null, " / ")'), `Fragment default param not transformed: ${js}`);
    assert.ok(js.includes('h("div", null,'), `Arrow body JSX not transformed: ${js}`);
    assert.ok(js.includes('/foo/.source.length'), `Regex comparison corrupted: ${js}`);
    assert.ok(!/<span\b|<div\b|<>/.test(js), `Raw JSX leaked: ${js}`);
  });

  // Upstream: evanw/esbuild#2102 ("add support of TS Optional variance annotations")
  it('parses combined TypeScript variance/const type parameter modifiers (<in out T>, <const out T>, <const in out T>)', () => {
    const js1 = transformJsx('const f = <in out T>(x: T) => <div>{String(x)}</div>;', { filename: 'v.tsx' });
    assert.ok(js1.includes('<in out T>(x: T) => h("div", null, String(x))'), `Got: ${js1}`);

    const js2 = transformJsx('const g = <const out T>(x: T) => <span>{String(x)}</span>;', { filename: 'v.tsx' });
    assert.ok(js2.includes('<const out T>(x: T) => h("span", null, String(x))'), `Got: ${js2}`);

    const js3 = transformJsx('const hFn = <const in out T>(x: T) => <p>{String(x)}</p>;', { filename: 'v.tsx' });
    assert.ok(js3.includes('<const in out T>(x: T) => h("p", null, String(x))'), `Got: ${js3}`);
  });

  // Node 24 `stripTypeScriptTypes` / `verbatimModuleSyntax` contract:
  // Only declaration-level `import type ...` / `export type ...` are fully erased (`typeOnly: true`).
  // Inline `import { type X } from ...` / `export { type X } from ...` emit live runtime side-effect
  // imports (`import {} from ...` / `export {} from ...`) in Node 24 and MUST stay `typeOnly: false`.
  it('marks only declaration-level `import type`/`export type` as typeOnly and treats inline `import { type X }` as runtime', () => {
    const typeOnlyCases = [
      'import type { Foo, Bar as Baz } from "./types";',
      'import type * as Types from "./types";',
      'import type DefaultType from "./types";',
      'import type from from "./types";',
      'export type { Foo, Bar as B } from "./types";',
      'export type * from "./types";',
      'export type * as Types from "./types";',
    ];
    for (const src of typeOnlyCases) {
      const specs = extractImportSpecifiers(src);
      assert.equal(specs.length, 1, `Expected 1 specifier for: ${src}`);
      assert.equal(specs[0].typeOnly, true, `Expected typeOnly=true for: ${src}`);
    }

    // Verify Node 24 stripTypeScriptTypes and compileTsx erase declaration-level `import type`
    // while keeping a live runtime import/export for inline `type` specifiers
    const strippedDeclImport = compileTsx('import type { Foo } from "./side-effect";\nexport const ok = 1;\n', 'decl.ts');
    assert.ok(!strippedDeclImport.includes('./side-effect'), strippedDeclImport);
    const strippedInlineImport = compileTsx('import { type Foo } from "./side-effect";\nexport const ok = 1;\n', 'inline.ts');
    assert.match(strippedInlineImport, /import\s*\{\s*\}\s*from\s*["']\.\/side-effect["']/, strippedInlineImport);
    const strippedInlineExport = stripTypeScriptTypes('export { type Foo } from "./side-effect";\n');
    assert.match(strippedInlineExport, /export\s*\{\s*\}\s*from\s*["']\.\/side-effect["']/, strippedInlineExport);

    const inlineTypeOnlyCases = [
      'import { type Foo, type Bar as Baz } from "./types";',
      'import { type "foo" as F } from "./types";',
      'import { type type } from "./types";',
      'import { type type as T } from "./types";',
      'import { type as as A } from "./types";',
      'export { type Foo, type Bar as B } from "./types";',
    ];
    for (const src of inlineTypeOnlyCases) {
      const specs = extractImportSpecifiers(src);
      assert.equal(specs.length, 1, `Expected 1 specifier for: ${src}`);
      assert.equal(specs[0].typeOnly, false, `Expected typeOnly=false for: ${src}`);
      assert.equal(specs[0].inlineTypeOnly, true, `Expected inlineTypeOnly=true for: ${src}`);
    }

    const runtimeCases = [
      'import { type Foo, valueBar } from "./mixed";',
      'import def, { type Foo } from "./mixed-default";',
      'import type from "./default-named-type";',
      'import type, { Foo } from "./default-named-type";',
      'import { type } from "./val-named-type";',
      'import { type as t } from "./val-named-type-alias";',
      'import {} from "./side-effect";',
      'export { type Foo, realVal } from "./mixed";',
      'export { type } from "./val-type";',
      'export { type as t } from "./val-type-alias";',
    ];
    for (const src of runtimeCases) {
      const specs = extractImportSpecifiers(src);
      assert.equal(specs.length, 1, `Expected 1 specifier for: ${src}`);
      assert.equal(specs[0].typeOnly, false, `Expected typeOnly=false for: ${src}`);
      assert.equal(specs[0].inlineTypeOnly, undefined, `Expected inlineTypeOnly=undefined for: ${src}`);
    }
  });

  // Upstream: evanw/esbuild#2143 ("Semicolon parsing not consistent with Chrome/NodeJS")
  // Upstream: evanw/esbuild#2201 ("Possible regression with 0.14.37 and new ASI behavior")
  it('preserves ASI and terminates // comments across CR (\\r) and Unicode LineTerminators (\\u2028, \\u2029) in minifyJs', () => {
    const crAsi = minifyJs('const a = 1\rconst b = 2\rreturn a + b');
    assert.equal(crAsi, 'const a = 1\nconst b = 2\nreturn a + b\n');

    const crComment = minifyJs('// header\rconst a = 1;');
    assert.equal(crComment, 'const a = 1;\n');

    const lsComment = minifyJs('// unicode ls\u2028const a = 1;');
    assert.equal(lsComment, 'const a = 1;\n');

    const psAsi = minifyJs('const a = 1\u2029const b = 2');
    assert.equal(psAsi, 'const a = 1\nconst b = 2\n');

    const blockCrAsi = minifyJs('function f() { return /*\r*/ 42; }');
    assert.equal(blockCrAsi, 'function f() { return \n42; }\n');
  });

  // Upstream: evanw/esbuild#3418 ("Encoding svg dataurl")
  // Upstream: evanw/esbuild#4045 ("SVG content not URL encoded when using dataurl loader")
  it('preserves unquoted inline SVG data URIs containing parentheses/quotes in minifyCss and production buildProject', async () => {
    const css = [
      '.icon {',
      '  background: url(data:image/svg+xml;utf8,<svg xmlns="http://www.w3.org/2000/svg"><path fill="rgb(255, 0, 0)" transform="rotate(45)" d="M0 0"/></svg>);',
      '  color: red;',
      '}',
      '.next {',
      '  content: "still valid";',
      '  padding: 4px;',
      '}',
    ].join('\n');

    const min = minifyCss(css);
    assert.ok(
      min.includes('url(data:image/svg+xml;utf8,<svg xmlns="http://www.w3.org/2000/svg"><path fill="rgb(255, 0, 0)" transform="rotate(45)" d="M0 0"/></svg>);color:red}'),
      `SVG data URI or trailing rule corrupted: ${min}`,
    );
    assert.ok(min.includes('.next{content:"still valid";padding:4px}'), `Subsequent rule corrupted: ${min}`);

    // Single-line SVG text apostrophe (`don't`) + unbalanced quote must NOT pair across `);` with later quotes
    const singleLine = '.a{background:url(data:image/svg+xml,<svg><text>don\'t</text><path data-note="1) ok"/></svg>);content:"it\'s"} .b { padding: 8px; }';
    const minSingle = minifyCss(singleLine);
    assert.ok(
      minSingle.includes('.a{background:url(data:image/svg+xml,<svg><text>don\'t</text><path data-note="1) ok"/></svg>);content:"it\'s"}.b{padding:8px}'),
      `Single-line SVG apostrophe runaway in minifyCss: ${minSingle}`,
    );

    // Also verify buildProject's rewriteCssUrls does not truncate SVG data URI and still rewrites sibling @import/url()
    // including single-line rules where SVG text nodes contain apostrophes (`don't`) and later declarations contain `'`/`"`.
    const ws = makeTempDir('esbuild-svg-url-');
    writeFile(ws, 'nulweld.json', { imports: {} });
    writeFile(ws, 'app/index.html', '<!doctype html><html><head><link rel="stylesheet" href="./app.css"></head><body>ok</body></html>');
    writeFile(ws, 'app/logo.svg', '<svg xmlns="http://www.w3.org/2000/svg"/>');
    writeFile(ws, 'app/extra.css', '.extra { opacity: 1; }\n');
    writeFile(
      ws,
      'app/app.css',
      '.a{background:url(data:image/svg+xml,<svg><text>don\'t</text></svg>);content:"it\'s"} @import url(./extra.css);\n.icon { background: url(data:image/svg+xml;utf8,<svg xmlns="http://www.w3.org/2000/svg"><path fill="rgb(255, 0, 0)" transform="rotate(45)" data-note="1) ok"/></svg>); }\n.other { background: url(./logo.svg); }\n',
    );
    const outDir = path.join(ws, 'dist');
    const built = await buildProject({ dir: path.join(ws, 'app'), out: outDir, workspaceRoot: ws, minify: true, silent: true });
    const cssEntry = built.files.find((f) => f.original === '/app.css');
    assert.ok(cssEntry, 'Expected emitted app.css file');
    const emittedCss = fs.readFileSync(path.join(outDir, cssEntry.output.replace(/^\/+/, '')), 'utf8');
    assert.ok(
      emittedCss.includes('url(data:image/svg+xml,<svg><text>don\'t</text></svg>);content:"it\'s"}'),
      `Single-line SVG apostrophe runaway in buildProject: ${emittedCss}`,
    );
    assert.ok(
      emittedCss.includes('url(data:image/svg+xml;utf8,<svg xmlns="http://www.w3.org/2000/svg"><path fill="rgb(255, 0, 0)" transform="rotate(45)" data-note="1) ok"/></svg>)'),
      `Emitted CSS corrupted inline SVG data URI: ${emittedCss}`,
    );
    assert.match(emittedCss, /@import url\(\.\/extra\.[0-9a-f]{8}\.css\);/, `Expected @import url() hashed: ${emittedCss}`);
    assert.ok(emittedCss.includes('.other{background:url(./logo.svg)}'), `Subsequent url() rule broken: ${emittedCss}`);
  });
});

// ============================================================================
// 3. Vite security CVEs & dev-server regressions (vitejs/vite)
// ============================================================================

describe('vitejs/vite security regressions — CVE-2025-32395, CVE-2025-24010, and vitejs/vite#21849', () => {
  // Upstream: vitejs/vite GHSA-356w-63v5-8wf4 (CVE-2025-32395 — invalid `#` in HTTP request-target)
  // Upstream: vitejs/vite GHSA-vg6x-rcgg-rjx6 (CVE-2025-24010 — cross-origin dev server requests)
  // Upstream: vitejs/vite#21849 (allow same-site cross-port local scripts while blocking cross-site)
  it('rejects raw `#` in request-target (400) and blocks cross-site subresource & untrusted Origin requests (403) while allowing navigations and same-site dev requests', async () => {
    const appDir = makeTempDir('vite-cves-');
    writeFile(appDir, 'index.html', '<!doctype html><html><body>dev-ok</body></html>');
    writeFile(appDir, '.env', 'API_SECRET=top-secret\n');
    writeFile(appDir, 'app.ts', 'export const ok = 42;\n');
    writeFile(appDir, 'foo#bar.ts', 'export const hashFile = true;\n');

    const dev = await startDevServer({ dir: appDir, port: 0, host: '127.0.0.1', workspaceRoot: appDir, silent: true, managedWatch: true });
    const hostHdr = `127.0.0.1:${dev.port}`;
    try {
      // 1. CVE-2025-32395: raw `#` fragment in request-target -> 400 Bad Request
      const rawHash = await sendRawHttp(dev.port, 'GET /#../../.env', { Host: hostHdr });
      assert.equal(rawHash.status, 400, `Expected 400 for raw # in request-target, got ${rawHash.statusLine}`);

      const rawHashUpgrade = await sendRawHttp(dev.port, 'GET /ws/live#bypass', {
        Host: hostHdr,
        Origin: `http://127.0.0.1:${dev.port}`,
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
      });
      assert.equal(rawHashUpgrade.status, 400, `Expected 400 for raw # in WS upgrade, got ${rawHashUpgrade.statusLine}`);

      // Percent-encoded `%23` filename still works cleanly
      const encodedHash = await sendRawHttp(dev.port, 'GET /foo%23bar.ts', { Host: hostHdr });
      assert.equal(encodedHash.status, 200);
      assert.ok(encodedHash.body.includes('hashFile = true'));

      // 2. CVE-2025-24010: untrusted Origin header or Origin: null -> 403 Forbidden
      const evilOrigin = await sendRawHttp(dev.port, 'GET /app.ts', {
        Host: hostHdr,
        Origin: 'https://evil.example',
      });
      assert.equal(evilOrigin.status, 403);

      const nullOrigin = await sendRawHttp(dev.port, 'GET /app.ts', {
        Host: hostHdr,
        Origin: 'null',
      });
      assert.equal(nullOrigin.status, 403);

      // Cross-site classic `<script>` / no-cors subresource (no Origin header, Sec-Fetch-Site: cross-site) -> 403 Forbidden
      const crossSiteScript = await sendRawHttp(dev.port, 'GET /app.ts', {
        Host: hostHdr,
        'Sec-Fetch-Site': 'cross-site',
        'Sec-Fetch-Mode': 'no-cors',
        'Sec-Fetch-Dest': 'script',
      });
      assert.equal(crossSiteScript.status, 403);

      // Cross-site iframe & cross-site POST navigation -> 403 Forbidden
      const crossSiteIframe = await sendRawHttp(dev.port, 'GET /', {
        Host: hostHdr,
        'Sec-Fetch-Site': 'cross-site',
        'Sec-Fetch-Mode': 'navigate',
        'Sec-Fetch-Dest': 'iframe',
      });
      assert.equal(crossSiteIframe.status, 403);

      const crossSitePost = await sendRawHttp(dev.port, 'POST /', {
        Host: hostHdr,
        'Sec-Fetch-Site': 'cross-site',
        'Sec-Fetch-Mode': 'navigate',
        'Sec-Fetch-Dest': 'document',
        'Content-Length': '0',
      });
      assert.equal(crossSitePost.status, 403);

      // 3. Top-level cross-site navigation (clicking a link to dev app) -> 200 OK
      const crossSiteNav = await sendRawHttp(dev.port, 'GET /', {
        Host: hostHdr,
        Accept: 'text/html',
        'Sec-Fetch-Site': 'cross-site',
        'Sec-Fetch-Mode': 'navigate',
        'Sec-Fetch-Dest': 'document',
      });
      assert.equal(crossSiteNav.status, 200);
      assert.ok(crossSiteNav.body.includes('dev-ok'));

      // 4. vitejs/vite#21849: same-site multi-port local dev server request -> 200 OK
      const sameSiteMultiPort = await sendRawHttp(dev.port, 'GET /app.ts', {
        Host: hostHdr,
        Origin: 'http://localhost:4299',
        'Sec-Fetch-Site': 'same-site',
        'Sec-Fetch-Mode': 'cors',
        'Sec-Fetch-Dest': 'script',
      });
      assert.equal(sameSiteMultiPort.status, 200);
      assert.ok(sameSiteMultiPort.body.includes('ok = 42'));
    } finally {
      await dev.close();
    }
  });
});

// ============================================================================
// 4. Nx workspace engine regressions (nrwl/nx)
// ============================================================================

describe('nrwl/nx regressions — cycle path reporting, wildcard boundaries, symlinked cache root, and Windows affected paths', () => {
  // Upstream: nrwl/nx#1990 & nrwl/nx#33716 (circular project dependency diagnostics)
  it('reports the exact directed cycle path in topoSortProjects without blaming non-cyclic downstream dependents', () => {
    const graph = {
      nodes: { a: {}, b: {}, clean: {}, downstream: {} },
      dependencies: {
        a: new Set(['b']),
        b: new Set(['a']),
        clean: new Set([]),
        downstream: new Set(['a']),
      },
      dependents: {
        a: new Set(['b', 'downstream']),
        b: new Set(['a']),
        clean: new Set([]),
        downstream: new Set([]),
      },
      edges: [],
    };
    assert.throws(
      () => topoSortProjects(graph, null, { allowCycles: false }),
      (err) => {
        assert.match(err.message, /Circular project dependency detected: a -> b -> a/);
        assert.ok(!err.message.includes('downstream'), `Non-cyclic dependent "downstream" must not be blamed: ${err.message}`);
        return true;
      },
    );
  });

  // Upstream: nrwl/nx#6306 ("Ability to allow eslint deps and !deps rules to accept wildcards")
  // H-7: declaration-level `import type` is exempt from runtime boundaries, while inline `import { type X }`
  // emits a live runtime side-effect import under Node 24 `stripTypeScriptTypes` and MUST be flagged.
  it('supports wildcard `*` and glob (`scope:*`) tag rules in checkWorkspaceBoundaries, exempts `import type`, and flags inline `import { type ... }`', () => {
    const ws = makeTempDir('nx-boundaries-');
    writeFile(ws, 'nulweld.json', {
      workspace: {
        scope: 'acme',
        boundaries: {
          enforce: true,
          rules: [
            { sourceTag: 'scope:admin', onlyDependOnLibsWithTags: ['*'] },
            { sourceTag: 'scope:erp', onlyDependOnLibsWithTags: ['scope:erp*', 'scope:shared'] },
            { sourceTag: 'scope:isolated', notDependOnLibsWithTags: ['*'] },
            { sourceTag: 'runtime:browser', notDependOnLibsWithTags: ['runtime:node'] },
          ],
        },
      },
      imports: {},
    });
    writeFile(ws, 'libs/node-sdk/project.json', {
      name: 'node-sdk',
      projectType: 'library',
      runtime: 'node',
      importPath: '@acme/node-sdk',
      tags: ['type:lib', 'runtime:node', 'scope:shared'],
    });
    writeFile(ws, 'libs/node-sdk/index.ts', 'export interface OrderDto { id: string }\nexport const readDisk = () => 1;\n');
    writeFile(ws, 'libs/erp-domain/project.json', {
      name: 'erp-domain',
      projectType: 'library',
      runtime: 'isomorphic',
      importPath: '@acme/erp-domain',
      tags: ['type:lib', 'runtime:isomorphic', 'scope:erp-core'],
    });
    writeFile(ws, 'libs/erp-domain/index.ts', 'export const domain = 1;\n');
    writeFile(ws, 'libs/billing/project.json', {
      name: 'billing',
      projectType: 'library',
      runtime: 'isomorphic',
      importPath: '@acme/billing',
      tags: ['type:lib', 'runtime:isomorphic', 'scope:billing'],
    });
    writeFile(ws, 'libs/billing/index.ts', 'export const bill = 1;\n');

    // Admin app (`onlyDependOnLibsWithTags: ['*']`) can depend on billing
    writeFile(ws, 'apps/admin/project.json', {
      name: 'admin',
      projectType: 'application',
      runtime: 'browser',
      tags: ['type:app', 'runtime:browser', 'scope:admin'],
    });
    writeFile(ws, 'apps/admin/main.ts', 'import { bill } from "@acme/billing";\nconsole.log(bill);\n');

    // ERP app (`onlyDependOnLibsWithTags: ['scope:erp*', 'scope:shared']`) can depend on `scope:erp-core`
    // AND can do declaration-level `import type { OrderDto } from "@acme/node-sdk"` without runtime violation
    writeFile(ws, 'apps/erp/project.json', {
      name: 'erp',
      projectType: 'application',
      runtime: 'browser',
      tags: ['type:app', 'runtime:browser', 'scope:erp'],
    });
    writeFile(
      ws,
      'apps/erp/main.ts',
      'import { domain } from "@acme/erp-domain";\nimport type { OrderDto } from "@acme/node-sdk";\nexport const x: OrderDto = { id: String(domain) };\n',
    );

    // Isolated app (`notDependOnLibsWithTags: ['*']`) MUST be blocked from depending on any lib
    writeFile(ws, 'apps/isolated/project.json', {
      name: 'isolated',
      projectType: 'application',
      runtime: 'browser',
      tags: ['type:app', 'runtime:browser', 'scope:isolated'],
    });
    writeFile(ws, 'apps/isolated/main.ts', 'import { bill } from "@acme/billing";\nconsole.log(bill);\n');

    const loaded = loadWorkspace(ws, { rootDir: ws });
    const graph = buildProjectGraph(loaded);

    assert.equal(checkWorkspaceBoundaries(loaded, { graph, projects: ['admin'] }).ok, true);
    assert.equal(checkWorkspaceBoundaries(loaded, { graph, projects: ['erp'] }).ok, true);
    assert.equal(auditProject({ dir: ws, projectName: 'erp', silent: true }).ok, true);

    const isoCheck = checkWorkspaceBoundaries(loaded, { graph, projects: ['isolated'] });
    assert.equal(isoCheck.ok, false);
    assert.ok(
      isoCheck.violations.some((v) => v.type === 'boundary_tag_constraint' && v.targetProject === 'billing'),
      `Expected wildcard notDependOnLibsWithTags=['*'] violation, got: ${JSON.stringify(isoCheck.violations)}`,
    );

    // Inline `import { type OrderDto } from "@acme/node-sdk"` emits a live runtime side-effect import
    // under Node 24 stripTypeScriptTypes and MUST be flagged by both boundaries and audit!
    writeFile(
      ws,
      'apps/erp/main.ts',
      'import { domain } from "@acme/erp-domain";\nimport { type OrderDto } from "@acme/node-sdk";\nexport const x: OrderDto = { id: String(domain) };\n',
    );
    const graphInlineType = buildProjectGraph(loaded);
    const inlineCheck = checkWorkspaceBoundaries(loaded, { graph: graphInlineType, projects: ['erp'] });
    assert.equal(inlineCheck.ok, false);
    assert.ok(
      inlineCheck.violations.some((v) => v.type === 'boundary_runtime_mismatch'),
      `Expected boundary_runtime_mismatch for inline import { type OrderDto }, got: ${JSON.stringify(inlineCheck.violations)}`,
    );
    const inlineAudit = auditProject({ dir: ws, projectName: 'erp', silent: true });
    assert.equal(inlineAudit.ok, false);
    assert.ok(
      inlineAudit.violations.some(
        (v) => v.type === 'unmapped_import' || v.type === 'boundary_runtime_mismatch',
      ),
      `Expected auditProject to reject inline import { type OrderDto } from runtime:node lib, got: ${JSON.stringify(inlineAudit.violations)}`,
    );

    // Mixed inline type + runtime value import from node-sdk MUST also fail runtime boundary
    writeFile(
      ws,
      'apps/erp/main.ts',
      'import { type OrderDto, readDisk } from "@acme/node-sdk";\nexport const x: OrderDto = { id: String(readDisk()) };\n',
    );
    const graphMixed = buildProjectGraph(loaded);
    const mixedCheck = checkWorkspaceBoundaries(loaded, { graph: graphMixed, projects: ['erp'] });
    assert.equal(mixedCheck.ok, false);
    assert.ok(mixedCheck.violations.some((v) => v.type === 'boundary_runtime_mismatch'));
  });

  // Upstream: nrwl/nx#37440 ("Edits inside a symlinked directory input don't change the task hash")
  // Upstream: nrwl/nx#37460 ("Editing the file a symlinked input points to replays the old outputs")
  it('invalidates computeTaskHash when a symlinked source file/directory changes inside a symlinked workspace root', (t) => {
    const parent = makeTempDir('nx-symlink-cache-');
    const realWs = path.join(parent, 'real-ws');
    const linkedWs = path.join(parent, 'linked-ws');
    writeFile(realWs, 'nulweld.json', { workspace: { scope: 'acme' }, imports: {} });
    writeFile(realWs, 'libs/shared/project.json', {
      name: 'shared',
      projectType: 'library',
      runtime: 'isomorphic',
      importPath: '@acme/shared',
    });
    const sharedSrc = writeFile(realWs, 'libs/shared/src/value.ts', 'export const V = 1;\n');
    writeFile(realWs, 'apps/web/project.json', {
      name: 'web',
      projectType: 'application',
      runtime: 'browser',
    });
    writeFile(realWs, 'apps/web/index.html', '<!doctype html><html><body>hi</body></html>');

    const linkType = process.platform === 'win32' ? 'junction' : 'dir';
    try {
      fs.symlinkSync(realWs, linkedWs, linkType);
      fs.symlinkSync(path.join(realWs, 'libs', 'shared', 'src'), path.join(realWs, 'apps', 'web', 'linked-src'), linkType);
    } catch (err) {
      t.skip(`Symlinks/junctions unavailable: ${err.code || err.message}`);
      return;
    }

    const ws = loadWorkspace(linkedWs, { rootDir: linkedWs });
    const graph = buildProjectGraph(ws);
    const target = ws.projects.web.targets.build;

    const hash1 = computeTaskHash(ws, graph, { projectName: 'web', targetName: 'build', target });
    fs.writeFileSync(sharedSrc, 'export const V = 2;\n', 'utf8');
    const hash2 = computeTaskHash(ws, graph, { projectName: 'web', targetName: 'build', target });

    assert.notEqual(hash1, hash2, 'Editing a file inside a symlinked directory under a symlinked workspace root must invalidate the cache hash');
  });

  // Upstream: nrwl/nx#38181 ("on Windows: inferred inputs and outputs use backslashes...")
  it('normalizes Windows backslash paths, absolute workspace paths, and rejects outside paths in getChangedFiles / computeAffectedProjects', () => {
    const wsDir = makeTempDir('nx-affected-win-');
    const outsideDir = makeTempDir('nx-affected-outside-');
    writeFile(wsDir, 'nulweld.json', { workspace: { scope: 'acme' }, imports: {} });
    writeFile(wsDir, 'libs/shared/project.json', {
      name: 'shared',
      projectType: 'library',
      runtime: 'isomorphic',
      importPath: '@acme/shared',
    });
    writeFile(wsDir, 'libs/shared/index.ts', 'export const s = 1;\n');
    writeFile(wsDir, 'apps/web/project.json', {
      name: 'web',
      projectType: 'application',
      runtime: 'browser',
    });
    writeFile(wsDir, 'apps/web/main.ts', 'import { s } from "@acme/shared";\nconsole.log(s);\n');

    const ws = loadWorkspace(wsDir, { rootDir: wsDir });
    const graph = buildProjectGraph(ws);

    // Absolute path inside workspace + Windows backslashes + outside path (ignored)
    const absSharedFile = path.join(wsDir, 'libs', 'shared', 'index.ts');
    const outsideFile = path.join(outsideDir, 'unrelated.ts');
    const changed = getChangedFiles(wsDir, {
      files: [absSharedFile, '.\\libs\\shared\\..\\shared\\index.ts', outsideFile],
    });
    assert.deepEqual(changed.files, ['libs/shared/index.ts']);

    const aff = computeAffectedProjects(ws, graph, { files: [absSharedFile] });
    assert.equal(aff.affectsAll, false);
    assert.deepEqual(aff.touchedProjects, ['shared']);
    assert.deepEqual(aff.affectedProjects, ['shared', 'web']);

    // Case-insensitive global config/dir matching on Windows
    if (process.platform === 'win32') {
      const globalAff = computeAffectedProjects(ws, graph, { files: ['NULWELD.JSON'] });
      assert.equal(globalAff.affectsAll, true);
      const vendorAff = computeAffectedProjects(ws, graph, { files: ['Vendor\\pkg\\index.js'] });
      assert.equal(vendorAff.affectsAll, true);
    }
  });
});

// ============================================================================
// 5. Verified CLI Code-Review Regressions (H-9, H-10, M-13, M-14, M-15, M-16, L-7, L-8)
// ============================================================================

describe('CLI code-review regressions — H-9, H-10, M-13, M-14, M-15, M-16, L-7, L-8', () => {
  it('H-10: compiles generic arrow functions with self-closing JSX spread elements while preserving division, comments, and regex literals', () => {
    const src = [
      'export const A = <T,>(a = <Icon {...props} />) => <div>{a}</div>;',
      'export const B = <T,>(a = <Icon active {...props} />) => <span>{a}</span>;',
      'export const C = <T,>(a = <Icon {...props} />) => 10 / 2;',
      'export const D = <T,>(a = <Icon {...props} />) => a; // ok',
      'export const E = <T,>(x: number, ok = (x < /foo/.source.length)) => <p>{String(ok)}</p>;',
      'export const F = <T,>(fn = (a: boolean, s: string) => { if (a) { b(); } return /foo/.test(s); }) => <div>{String(fn(true, "foo"))}</div>;',
    ].join('\n');
    const js = compileTsx(src, 'h10.tsx');
    assert.ok(js.includes('h(Icon, Object.assign({}, props))'), `Spread self-closing JSX failed: ${js}`);
    assert.ok(js.includes('h(Icon, Object.assign({ active: true }, props))'), `Active + spread JSX failed: ${js}`);
    assert.ok(js.includes('=> 10 / 2;'), `Division arrow corrupted: ${js}`);
    assert.ok(js.includes('=> a; // ok'), `Trailing comment arrow corrupted: ${js}`);
    assert.ok(js.includes('/foo/.source.length'), `Regex after < corrupted: ${js}`);
    assert.ok(js.includes('if (a) { b(); } return /foo/.test(s);'), `Regex after block corrupted: ${js}`);
    assert.ok(!/<Icon\b|<div\b|<span\b|<p\b/.test(js), `Raw JSX leaked: ${js}`);
  });

  it('M-13: compiles unquoted inline SVG and path url(...) values containing bare apostrophes across rules, properties, and @include args', () => {
    const scss = [
      ".a { background: url(data:image/svg+xml,<svg><text>don't</text></svg>); color: red; }",
      ".b { background: url(/img/bob's.png); color: blue; }",
      "@mixin bg($u, $extra: 1px) { background: $u; border-width: $extra; }",
      ".c { @include bg(url(/img/bob's.png), 2px); }",
      ".d { @include bg(url(data:image/svg+xml,<svg xmlns=\"http://www.w3.org/2000/svg\"><path data-note=\"1) ok\"/><text>can't</text></svg>)); }",
      "$fallback: url(/img/bob's.png) !default;",
      ".e { background-image: $fallback, url(/img/alice's.png); }",
    ].join('\n');

    const css = compileScss(scss).css;
    assert.ok(css.includes("background: url(data:image/svg+xml,<svg><text>don't</text></svg>);"), css);
    assert.ok(css.includes('color: red;'), css);
    assert.ok(css.includes("background: url(/img/bob's.png);"), css);
    assert.ok(css.includes('color: blue;'), css);
    assert.ok(css.includes('border-width: 2px;'), css);
    assert.ok(css.includes('<path data-note="1) ok"/><text>can\'t</text>'), css);
    assert.ok(css.includes("background-image: url(/img/bob's.png), url(/img/alice's.png);"), css);
  });

  it('M-14: strips leading and inline comments (including unbalanced parens inside them) inside url(...) while preserving protocol-relative URLs and unclosed-comment errors', () => {
    const scss = [
      '$dir: "/img";',
      '.a {',
      '  background: url(/* lead ) */ "https://example.com/a.png" /* tail ) */);',
      '  mask-image: url(',
      '    // 1) leading comment',
      '    "https://example.com/b.png"',
      '  );',
      '  border-image: url(',
      '    // 1) leading before expr',
      '    $dir /* 2) mid comment */ + "/icon.png" // 3) trailing comment',
      '  );',
      '  list-style-image: url(//cdn.example.com/proto-relative.png);',
      '}',
    ].join('\n');

    const css = compileScss(scss).css;
    assert.ok(!css.includes('/* lead'), `Leading block comment leaked: ${css}`);
    assert.ok(!css.includes('/* tail'), `Trailing block comment leaked: ${css}`);
    assert.ok(!css.includes('// 1)'), `Leading // comment leaked: ${css}`);
    assert.ok(!css.includes('/* 2)'), `Mid block comment leaked: ${css}`);
    assert.ok(!css.includes('// 3)'), `Trailing // comment leaked: ${css}`);
    assert.ok(css.includes('"https://example.com/a.png"'), css);
    assert.ok(css.includes('"https://example.com/b.png"'), css);
    assert.ok(css.includes('border-image: url("/img/icon.png");'), css);
    assert.ok(css.includes('list-style-image: url(//cdn.example.com/proto-relative.png);'), css);

    // Unclosed block comment right after `url(` or inside unquoted Sass url() must throw a SyntaxError with location
    assert.throws(
      () => compileScss('.bad { background: url(/* unclosed "a.png"); }', 'bad.scss'),
      /Unclosed block comment in .*bad\.scss:1:/,
    );
    assert.throws(
      () => compileScss('$dir: "/img"; .bad { background: url($dir /* unclosed); }', 'bad2.scss'),
      /Unclosed block comment in .*bad2\.scss:1:/,
    );
  });

  it('L-7: preserves rules inside nested empty @media { ... } blocks by normalizing empty media lists to `all`', () => {
    const rOuterEmpty = compileScss('@media { @media (min-width: 600px) { .a { color: red; } } }').css.trim();
    assert.equal(rOuterEmpty, '@media all and (min-width: 600px) {\n  .a {\n    color: red;\n  }\n}');

    const rInnerEmpty = compileScss('@media screen { @media { .b { color: blue; } } }').css.trim();
    assert.equal(rInnerEmpty, '@media screen {\n  .b {\n    color: blue;\n  }\n}');

    const rBothEmpty = compileScss('@media { @media { .c { color: green; } } }').css.trim();
    assert.equal(rBothEmpty, '@media all {\n  .c {\n    color: green;\n  }\n}');
  });

  it('M-15, M-16, L-8: verifies BuildProjectOptions.externals .d.ts parity, case/symlink-insensitive project.json externals, and safe non-string boundary tag rules', async (t) => {
    // M-15: BuildProjectOptions declares `externals` and ImportSpecifierMatch declares `inlineTypeOnly`
    const dtsPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../packages/cli/index.d.ts');
    const dts = fs.readFileSync(dtsPath, 'utf8');
    const buildOptsBlock = /export interface BuildProjectOptions\s*\{([\s\S]*?)\}/.exec(dts);
    assert.ok(buildOptsBlock, 'BuildProjectOptions missing in packages/cli/index.d.ts');
    assert.match(buildOptsBlock[1], /\bexternals\?\s*:\s*(?:string\[\]\s*\|\s*string|string\s*\|\s*string\[\])\s*;/);
    const importSpecBlock = /export interface ImportSpecifierMatch\s*\{([\s\S]*?)\}/.exec(dts);
    assert.ok(importSpecBlock, 'ImportSpecifierMatch missing in packages/cli/index.d.ts');
    assert.match(importSpecBlock[1], /\binlineTypeOnly\?\s*:\s*boolean\s*;/);

    // L-8: non-string entries in boundary tag rule arrays do not throw TypeError
    const bWs = makeTempDir('l8-boundaries-');
    writeFile(bWs, 'nulweld.json', {
      workspace: {
        scope: 'acme',
        boundaries: {
          enforce: true,
          rules: [
            { sourceTag: 'scope:web', notDependOnLibsWithTags: [null, 42, undefined, 'scope:forbidden'] },
            { sourceTag: 'scope:web', onlyDependOnLibsWithTags: [null, 99, 'scope:ok'] },
          ],
        },
      },
      imports: {},
    });
    writeFile(bWs, 'libs/ok/project.json', {
      name: 'ok',
      projectType: 'library',
      runtime: 'isomorphic',
      importPath: '@acme/ok',
      tags: ['type:lib', 'runtime:isomorphic', 'scope:ok'],
    });
    writeFile(bWs, 'libs/ok/index.ts', 'export const ok = 1;\n');
    writeFile(bWs, 'apps/web/project.json', {
      name: 'web',
      projectType: 'application',
      runtime: 'browser',
      tags: ['type:app', 'runtime:browser', 'scope:web'],
    });
    writeFile(bWs, 'apps/web/main.ts', 'import { ok } from "@acme/ok";\nconsole.log(ok);\n');
    const bLoaded = loadWorkspace(bWs, { rootDir: bWs });
    assert.equal(checkWorkspaceBoundaries(bLoaded).ok, true);

    // M-16: collectBuildExternals matches project.json rootDir across Windows mixed-case & symlinked paths
    const parent = makeTempDir('m16-ext-');
    const realWs = path.join(parent, 'real-ws');
    const linkedWs = path.join(parent, 'linked-ws');
    writeFile(realWs, 'nulweld.json', { workspace: { scope: 'acme' }, imports: {} });
    writeFile(realWs, 'apps/web/project.json', {
      name: 'web',
      projectType: 'application',
      runtime: 'browser',
      targets: { build: { options: { externals: ['virtual:env'] } } },
    });
    writeFile(realWs, 'apps/web/index.html', '<!doctype html><html><body><script type="module" src="./main.js"></script></body></html>');
    writeFile(realWs, 'apps/web/main.js', 'import env from "virtual:env";\nconsole.log(env);\n');

    if (process.platform === 'win32') {
      const mixedAppDir = path.join(realWs, 'APPS', 'WEB');
      const resCase = await buildProject({
        dir: mixedAppDir,
        out: path.join(parent, 'dist-case'),
        workspaceRoot: realWs,
        silent: true,
      });
      assert.ok(resCase.files.length > 0);
    }

    const linkType = process.platform === 'win32' ? 'junction' : 'dir';
    try {
      fs.symlinkSync(realWs, linkedWs, linkType);
    } catch (err) {
      t.skip(`Symlinks/junctions unavailable: ${err.code || err.message}`);
      return;
    }
    const resSym = await buildProject({
      dir: path.join(linkedWs, 'apps', 'web'),
      out: path.join(parent, 'dist-sym'),
      workspaceRoot: realWs,
      silent: true,
    });
    assert.ok(resSym.files.length > 0);

    // M-12 negative check: un-externalized missing relative import must still fail build across symlinked dir
    writeFile(
      realWs,
      'apps/web/main.js',
      'import env from "virtual:env";\nimport "./missing-rel.js";\nconsole.log(env);\n',
    );
    await assert.rejects(
      () =>
        buildProject({
          dir: path.join(linkedWs, 'apps', 'web'),
          out: path.join(parent, 'dist-sym-fail'),
          workspaceRoot: realWs,
          silent: true,
        }),
      /unresolved import[\s\S]*\.\/missing-rel\.js/i,
    );
  });
});
