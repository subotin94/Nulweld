import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { minifyCss, minifyJs } from '../../packages/cli/lib/minify.mjs';
import { buildProject } from '../../packages/cli/lib/builder.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const CLI_ENTRY = path.resolve(__dirname, '../../packages/cli/nulweld.mjs');

describe('@nulweld/cli — Standalone --ssr Build, Critical-Only modulepreload & Safe Minification', () => {
  it('minifies CSS safely while preserving calc(), color-mix(), strings, and license headers', () => {
    const raw = `
      /*! License Header */
      /* Strip me */
      .hero {
        background: color-mix(in srgb, var(--color-primary-default) 16%, transparent);
        padding: calc(1rem + 2px);
        content: "keep   spaces /* inside string */";
      }
      @media (max-width: 900px) and (min-width: 320px) {
        .hero { display: flex; }
      }
    `;
    const min = minifyCss(raw);
    assert.ok(min.includes('/*! License Header */'));
    assert.equal(min.includes('Strip me'), false);
    assert.ok(min.includes('calc(1rem + 2px)'));
    assert.ok(min.includes('color-mix(in srgb,var(--color-primary-default) 16%,transparent)'));
    assert.ok(min.includes('"keep   spaces /* inside string */"'));
    assert.ok(min.includes('and (min-width:320px)'));
    assert.ok(min.length < raw.length * 0.85);
  });

  it('minifies JS safely while preserving regex literals, template strings, and ASI newlines', async () => {
    const raw = `
      /*! MIT */
      // Strip single-line comment
      const re = /https?:\\/\\/[^/]+/gi; // trailing comment
      const msg = \`hello // not comment \${1 + /* inner */ 2}\`;
      export function add(a, b) {
        /* block comment */
        return a + b
      }
      export { re, msg };
    `;
    const min = minifyJs(raw);
    assert.ok(min.includes('/*! MIT */'));
    assert.equal(min.includes('Strip single-line comment'), false);
    assert.equal(min.includes('trailing comment'), false);
    assert.equal(min.includes('block comment'), false);
    assert.ok(min.includes('/https?:\\/\\/[^/]+/gi'));
    assert.ok(min.includes('hello // not comment'));
    // Must parse and execute cleanly as a real ES Module
    const mod = await import(`data:text/javascript;base64,${Buffer.from(min, 'utf8').toString('base64')}`);
    assert.equal(mod.add(20, 22), 42);
    assert.equal(mod.msg, 'hello // not comment 3');
  });

  it('builds standalone SSR bundle into .ssr/ (excluded from client dist), minifies assets, and keeps lazy dynamic import() out of modulepreload', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nulweld-ssr-build-'));
    try {
      const appDir = path.join(tmp, 'web');
      const outDir = path.join(tmp, 'dist');
      fs.mkdirSync(appDir, { recursive: true });
      fs.writeFileSync(
        path.join(tmp, 'nulweld.json'),
        JSON.stringify({ name: 'ssr-test', imports: {} }, null, 2),
        'utf8',
      );
      fs.writeFileSync(
        path.join(appDir, 'index.html'),
        '<!doctype html><html><head><!--ssr-head--><link rel="stylesheet" href="/styles.css"></head><body><div id="app"><!--ssr-outlet--></div><script type="module" src="/app.ts"></script></body></html>',
        'utf8',
      );
      fs.writeFileSync(
        path.join(appDir, 'styles.css'),
        '/* comment to strip */\nbody {\n  margin: 0;\n  padding: 0;\n}\n',
        'utf8',
      );
      fs.writeFileSync(
        path.join(appDir, 'lazy-page.ts'),
        'export default function LazyPage() { return "lazy"; }\n',
        'utf8',
      );
      fs.writeFileSync(
        path.join(appDir, 'app.ts'),
        'export function boot() { return import("./lazy-page.ts"); }\nboot();\n',
        'utf8',
      );
      fs.writeFileSync(
        path.join(appDir, 'ssr.ts'),
        'export function render() { return { html: "<main>SSR OK</main>", head: "<title>SSR</title>" }; }\n',
        'utf8',
      );

      const built = await buildProject({
        dir: appDir,
        out: outDir,
        ssrEntry: path.join(appDir, 'ssr.ts'),
        minify: true,
        workspaceRoot: tmp,
        silent: true,
      });

      assert.ok(built.ssrManifestPath && fs.existsSync(built.ssrManifestPath));
      const ssrManifest = JSON.parse(fs.readFileSync(built.ssrManifestPath, 'utf8'));
      assert.equal(ssrManifest.mode, 'ssr');
      assert.equal(ssrManifest.ssrEntry, 'ssr.js');
      assert.ok(fs.existsSync(path.join(outDir, '.ssr', 'ssr.js')));
      // SSR entry must NOT be emitted into public client root
      assert.equal(built.manifest['/ssr.js'], undefined);

      // CSS minified
      const cssOut = fs.readFileSync(path.join(outDir, built.manifest['/styles.css'].slice(1)), 'utf8');
      assert.equal(cssOut.includes('comment to strip'), false);
      assert.ok(cssOut.includes('margin:0'));

      // Critical-path-only modulepreload: app.js IS preloaded, lazy-page.js is NOT preloaded
      const htmlOut = fs.readFileSync(path.join(outDir, 'index.html'), 'utf8');
      assert.ok(htmlOut.includes(`<link rel="modulepreload" href="${built.manifest['/app.js']}">`));
      assert.equal(
        htmlOut.includes(`<link rel="modulepreload" href="${built.manifest['/lazy-page.js']}">`),
        false,
        'Dynamic import() lazy chunk must NOT be eagerly modulepreloaded',
      );
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('H-12: minifyJs handles control-paren/block-brace/prop-access regex disambiguation, export default regex, Unicode identifiers, and CRLF string continuations', async () => {
    const raw = [
      'export function checkControl(ok, s) {',
      '  if (ok) /foo\\/bar/i.test(s);',
      '  while (false) /baz/.test(s);',
      '  for (const x of [s]) /qux/.test(x);',
      '  return (10 + 2) / 2;',
      '}',
      'export function checkBraceAndProps(obj) {',
      '  function helper() { return 1; }',
      '  /hello/.test("hello");',
      '  const a = obj.return / 2;',
      '  const b = obj?.in / 2;',
      '  return a + b + helper();',
      '}',
      'export class Priv {',
      '  #return = 20;',
      '  half() { return this.#return / 2; }',
      '}',
      'export function checkUnicode() {',
      '  const π = 12;',
      '  const café = π / 2;',
      '  const 𐐀 = 8;',
      '  return café + 𐐀 / 2;',
      '}',
      'export const crlfSingle = \'hello\\\r\nworld\';',
      'export const crlfDouble = "foo\\\r\nbar";',
      'export const crlfTpl = `a\\\r\nb`;',
      'export default /default\\/re/gi;',
    ].join('\n');

    const min = minifyJs(raw);
    const mod = await import(`data:text/javascript;base64,${Buffer.from(min, 'utf8').toString('base64')}`);
    assert.equal(mod.checkControl(true, 'foo/bar'), 6);
    assert.equal(mod.checkBraceAndProps({ return: 8, in: 6 }), 8);
    assert.equal(new mod.Priv().half(), 10);
    assert.equal(mod.checkUnicode(), 10);
    assert.equal(mod.crlfSingle, 'helloworld');
    assert.equal(mod.crlfDouble, 'foobar');
    assert.equal(mod.crlfTpl, 'ab');
    assert.ok(mod.default instanceof RegExp);
    assert.equal(mod.default.test('default/re'), true);
  });

  it('H-13: minifyCss preserves comment token separation, backslash escapes outside strings, verbatim url(...), and custom-property whitespace toggles', () => {
    const raw = `
      .card {
        border: 1px/*c*/solid red;
        background: url(data:image/svg+xml;utf8,<svg xmlns="http://www.w3.org/2000/svg"><path d="M0 0"/></svg>) no-repeat;
        mask-image: url(https://example.com/a/*keep-me*/b.png);
      }
      @media screen/*c*/and (min-width: 600px) {
        .foo\\"bar { color: blue; }
        .\\'baz { display: block; }
      }
      :root {
        --toggle: ;
        --end-toggle:   }
      .toggled {
        --on: ;
        color: green;
      }
    `;
    const min = minifyCss(raw);
    assert.ok(min.includes('border:1px solid red'), `Expected non-fused comment boundary, got: ${min}`);
    assert.ok(min.includes('screen and (min-width:600px)'), `Expected non-fused media query, got: ${min}`);
    assert.ok(
      min.includes('url(data:image/svg+xml;utf8,<svg xmlns="http://www.w3.org/2000/svg"><path d="M0 0"/></svg>)'),
      `Expected verbatim data URI url(), got: ${min}`,
    );
    assert.ok(
      min.includes('url(https://example.com/a/*keep-me*/b.png)'),
      `Expected verbatim url() containing /* */, got: ${min}`,
    );
    assert.ok(min.includes('.foo\\"bar{color:blue}'), `Expected backslash-escaped quote in selector to stay outside string mode, got: ${min}`);
    assert.ok(min.includes(".\\'baz{display:block}"), `Expected backslash-escaped single quote in selector to work, got: ${min}`);
    assert.ok(min.includes('--toggle: ;'), `Expected --toggle: ; to preserve space, got: ${min}`);
    assert.equal(min.includes('--toggle:;'), false, `Must never collapse --toggle: ; to --toggle:;, got: ${min}`);
    assert.ok(min.includes('--end-toggle: }'), `Expected --end-toggle: } to preserve space before }, got: ${min}`);
    assert.equal(min.includes('--end-toggle:}'), false, `Must never collapse --end-toggle: } to --end-toggle:}, got: ${min}`);
    assert.ok(min.includes('--on: ;color:green'), `Expected --on: ;color:green, got: ${min}`);
  });

  it('M-15 & M-19: minify toggles Merkle asset hashes and workspace `build` resolves --ssr-entry from cwd & auto-discovers --ssr', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nulweld-m15-m19-'));
    try {
      const appDir = path.join(tmp, 'apps', 'web');
      const subCwd = path.join(tmp, 'subcwd');
      fs.mkdirSync(appDir, { recursive: true });
      fs.mkdirSync(subCwd, { recursive: true });
      fs.writeFileSync(
        path.join(tmp, 'nulweld.json'),
        JSON.stringify({ name: 'm15-ws', workspace: { appsDir: 'apps', libsDir: 'libs' }, imports: {} }, null, 2),
        'utf8',
      );
      fs.writeFileSync(
        path.join(appDir, 'project.json'),
        JSON.stringify(
          {
            name: 'web',
            projectType: 'application',
            runtime: 'browser',
            targets: { build: { executor: 'nulweld:build' } },
          },
          null,
          2,
        ),
        'utf8',
      );
      fs.writeFileSync(
        path.join(appDir, 'index.html'),
        '<!doctype html><html><head><link rel="stylesheet" href="/styles.css"></head><body><div id="app"><!--ssr-outlet--></div><script type="module" src="/app.ts"></script></body></html>',
        'utf8',
      );
      fs.writeFileSync(path.join(appDir, 'styles.css'), '/* comment */\nbody { margin: 0; }\n', 'utf8');
      fs.writeFileSync(path.join(appDir, 'app.ts'), '// comment\nexport const x = 1;\nconsole.log(x);\n', 'utf8');
      fs.writeFileSync(path.join(appDir, 'ssr.ts'), 'export function render() { return { html: "<p>auto-ssr</p>" }; }\n', 'utf8');
      fs.writeFileSync(path.join(subCwd, 'custom-ssr.ts'), 'export function render() { return { html: "<p>cwd-ssr</p>" }; }\n', 'utf8');

      // M-15: Toggling minify produces distinct Merkle-hashed filenames for both JS and CSS
      const unmin = await buildProject({
        dir: appDir,
        out: path.join(tmp, 'dist-unmin'),
        minify: false,
        workspaceRoot: tmp,
        silent: true,
      });
      const min = await buildProject({
        dir: appDir,
        out: path.join(tmp, 'dist-min'),
        minify: true,
        workspaceRoot: tmp,
        silent: true,
      });
      assert.notEqual(unmin.manifest['/app.js'], min.manifest['/app.js'], 'JS hash must change when minify toggles');
      assert.notEqual(unmin.manifest['/styles.css'], min.manifest['/styles.css'], 'CSS hash must change when minify toggles');

      // M-19a: Workspace `nulweld build web --ssr` auto-discovers apps/web/ssr.ts
      const outAuto = path.join(tmp, 'dist-auto-ssr');
      const autoRun = spawnSync(
        process.execPath,
        [CLI_ENTRY, 'build', 'web', '--ssr', '--out', outAuto, '--skip-cache'],
        { cwd: tmp, encoding: 'utf8' },
      );
      assert.equal(autoRun.status, 0, autoRun.stderr + autoRun.stdout);
      assert.ok(fs.existsSync(path.join(outAuto, '.ssr', 'ssr.js')), 'Expected --ssr auto-discovery in workspace build');
      assert.ok(fs.existsSync(path.join(outAuto, '.ssr', 'ssr-manifest.json')));

      // M-19b: Workspace `nulweld build web --ssr-entry ./custom-ssr.ts` from a subdirectory resolves relative to process.cwd()
      const outCwd = path.join(tmp, 'dist-cwd-ssr');
      const cwdRun = spawnSync(
        process.execPath,
        [CLI_ENTRY, 'build', 'web', '--ssr-entry', './custom-ssr.ts', '--out', outCwd, '--skip-cache'],
        { cwd: subCwd, encoding: 'utf8' },
      );
      assert.equal(cwdRun.status, 0, cwdRun.stderr + cwdRun.stdout);
      assert.ok(
        fs.existsSync(path.join(outCwd, '.ssr', 'custom-ssr.js')),
        'Expected --ssr-entry to resolve relative to process.cwd() in workspace build',
      );
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('H-14: minifyJs preserves regex literals after labeled/case/default blocks AND division after object/ternary braces', async () => {
    const raw = `
      export function run(cond, n) {
        let hitLabel = false;
        lbl: { break lbl; }
        hitLabel = /a\\//.test("a/"); // trailing comment

        let hitCase = false;
        let hitDefault = false;
        switch (n) {
          case cond ? 1 : 2: {
            hitCase = true;
            break;
          }
          /b\\//.test("b/");
          default: {
            hitDefault = true;
            break;
          }
          /c\\//.test("c/");
        }

        const objDiv = { a: { b: 1 } } / 2;
        const ternDiv = cond ? 10 : { b: 1 } / 2;
        const ternObjDiv = cond ? { a: 1 } : { b: 1 } / 2;
        return { hitLabel, hitCase, hitDefault, objDiv, ternDiv, ternObjDiv };
      }
    `;
    const min = minifyJs(raw);
    assert.ok(min.includes('/a\\//.test("a/")'), `Expected labeled-block regex preserved, got:\n${min}`);
    assert.ok(min.includes('/b\\//.test("b/")'), `Expected case-block regex preserved, got:\n${min}`);
    assert.ok(min.includes('/c\\//.test("c/")'), `Expected default-block regex preserved, got:\n${min}`);
    assert.equal(min.includes('trailing comment'), false);

    // Must parse and execute cleanly as valid ES module
    const mod = await import(`data:text/javascript;base64,${Buffer.from(min, 'utf8').toString('base64')}`);
    const res1 = mod.run(true, 1);
    assert.equal(res1.hitLabel, true);
    assert.equal(res1.hitCase, true);
    assert.equal(res1.hitDefault, false);
    assert.ok(Number.isNaN(res1.objDiv));
    assert.equal(res1.ternDiv, 10);
    assert.deepEqual(res1.ternObjDiv, { a: 1 });

    const res2 = mod.run(false, 99);
    assert.equal(res2.hitLabel, true);
    assert.equal(res2.hitCase, false);
    assert.equal(res2.hitDefault, true);
    assert.ok(Number.isNaN(res2.ternDiv));
    assert.ok(Number.isNaN(res2.ternObjDiv));
  });

  it('M-19: minifyCss preserves CSS backslash escapes (punctuation, hex + trailing space, escaped semicolons) without breaking descendant combinators or custom properties', () => {
    const raw = `
      .a\\: .b { color: red; }
      .a\\, .b { color: green; }
      .a\\3a  .b { color: blue; }
      .a\\00003a  .b { color: navy; }
      .a\\;}
      .c { --toggle: ; --foo\\:bar: ; --x: a\\;; }
    `;
    const min = minifyCss(raw);
    assert.ok(min.includes('.a\\: .b{color:red}'), `Expected .a\\: .b preserved, got: ${min}`);
    assert.ok(min.includes('.a\\, .b{color:green}'), `Expected .a\\, .b preserved, got: ${min}`);
    assert.ok(min.includes('.a\\3a  .b{color:blue}'), `Expected .a\\3a  .b hex-escape space + combinator preserved, got: ${min}`);
    assert.ok(min.includes('.a\\00003a  .b{color:navy}'), `Expected 6-digit hex-escape space + combinator preserved, got: ${min}`);
    assert.ok(min.includes('.a\\;}'), `Expected escaped semicolon before } preserved, got: ${min}`);
    assert.ok(min.includes('--toggle: ;'), `Expected whitespace-only custom prop preserved, got: ${min}`);
    assert.ok(min.includes('--foo\\:bar: ;'), `Expected escaped whitespace-only custom prop preserved, got: ${min}`);
    assert.ok(min.includes('--x:a\\;}'), `Expected escaped semicolon in last declaration preserved while dropping trailing unescaped ;, got: ${min}`);
  });
});
