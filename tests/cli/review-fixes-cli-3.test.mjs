import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';

import {
  auditProject,
  buildProject,
  checkWorkspaceBoundaries,
  createNulweldMcpHandler,
  extractImportSpecifiers,
  loadWorkspace,
} from '../../packages/cli/nulweld.mjs';
import {
  extractStyleReferences,
  stripStyleCommentsPreserveStringsAndUrls,
  tokenizeJS,
} from '../../packages/cli/lib/lexer.mjs';
import {
  collectTopLevelBindings,
  compileTsx,
  hasCodeDecorator,
  transformJsx,
} from '../../packages/cli/tsx-compiler.mjs';
import { compileScss } from '../../packages/cli/scss-compiler.mjs';
import {
  buildPackageCatalog,
  rewritePackageSource,
} from '../../scripts/pack-packages.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '../..');
const DIR_LINK_TYPE = process.platform === 'win32' ? 'junction' : 'dir';

const tempDirs = [];

function makeTempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `nulweld-cli-rev3-${prefix}`));
  tempDirs.push(dir);
  return dir;
}

function writeFile(root, relPath, content) {
  const full = path.join(root, relPath);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, typeof content === 'string' ? content : JSON.stringify(content, null, 2));
  return full;
}

after(() => {
  for (const dir of tempDirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {}
  }
});

describe('CLI Review Fixes — H-4, H-5, M-12, M-13, M-14, L-10', () => {
  it('H-4: tokenizeJS, extractImportSpecifiers, auditProject, checkWorkspaceBoundaries, rewritePackageSource, transformJsx, compileScss & mcp handle \\r, \\u2028, \\u2029 and ECMAScript whitespace', async () => {
    // 1. tokenizeJS & extractImportSpecifiers
    const cases = [
      { code: "// ok\u2028import fs from 'node:fs';", expected: 'node:fs', line: 2 },
      { code: "// ok\rimport fs from 'node:fs';", expected: 'node:fs', line: 2 },
      { code: "// ok\u2029import fs from 'node:fs';", expected: 'node:fs', line: 2 },
      { code: "#!/usr/bin/env node\u2028import fs from 'node:fs';", expected: 'node:fs', line: 2 },
      { code: "import\u2028fs\u2028from\u2028'node:fs';", expected: 'node:fs', line: 4 },
      { code: "import\ffs\vfrom\u00a0'node:fs';", expected: 'node:fs', line: 1 },
      { code: "import\ufefffs\u2000from\u3000'node:fs';", expected: 'node:fs', line: 1 },
      { code: "const re = /abc\u2028import fs from 'node:fs';", expected: 'node:fs', line: 2 },
      { code: "const re = /abc\\\u2028import fs from 'node:fs';", expected: 'node:fs', line: 2 },
      { code: "const s = 'unterminated\rimport fs from 'node:fs';", expected: 'node:fs', line: 2 },
    ];
    for (const tc of cases) {
      const specs = extractImportSpecifiers(tc.code);
      assert.equal(specs.length, 1, `Expected 1 specifier for ${JSON.stringify(tc.code)}, got ${JSON.stringify(specs)}`);
      assert.equal(specs[0].specifier, tc.expected);
      assert.equal(specs[0].line, tc.line, `Line mismatch for ${JSON.stringify(tc.code)}`);
    }

    // ES2019+: \u2028 / \u2029 stay valid inside string literals (must NOT split the string)
    const es2019Tokens = tokenizeJS("const s = 'hello\u2028world\u2029!';");
    const strTok = es2019Tokens.find((t) => t.type === 'string');
    assert.ok(strTok);
    assert.equal(strTok.value, 'hello\u2028world\u2029!');

    // eval('1+1') after \u2029 in line comment is tokenized cleanly on line 2
    const evalTokens = tokenizeJS("// ok\u2029eval('1+1');");
    assert.equal(evalTokens[0].type, 'ident');
    assert.equal(evalTokens[0].value, 'eval');
    assert.equal(evalTokens[0].line, 2);

    // Block comments and template literals count \r\n as 1 line and \r / \u2028 / \u2029 as line breaks
    const multiTokens = tokenizeJS('/* a\r\nb\rc\u2028d\u2029e */\nconst x = `1\r\n2\u20283`;\nconst y = 1;');
    const yTok = multiTokens.find((t) => t.type === 'ident' && t.value === 'y');
    assert.equal(yTok.line, 9);

    // 2. auditProject catches browser node:* imports, eval(), and external CSS imports hidden behind \r / \u2028 / \u2029 / \f / \u00a0
    const auditWs = makeTempDir('h4-audit-');
    writeFile(auditWs, 'package.json', { name: 'h4-audit-test', version: '1.0.0', type: 'module', engines: { node: '>=24.0.0' } });
    writeFile(auditWs, 'nulweld.json', {
      workspace: { scope: 'acme' },
      imports: { '@nulweld/web': '/packages/core/index.js' },
    });
    writeFile(auditWs, 'apps/web/project.json', {
      name: 'web',
      projectType: 'application',
      runtime: 'browser',
      tags: ['type:app', 'runtime:browser'],
    });
    writeFile(auditWs, 'apps/web/a.js', "// ok\u2028import fs from 'node:fs';\nconsole.log(fs);\n");
    writeFile(auditWs, 'apps/web/b.js', "// ok\rimport path from 'node:path';\nconsole.log(path);\n");
    writeFile(auditWs, 'apps/web/c.js', "// ok\u2029eval('1+1');\n");
    writeFile(auditWs, 'apps/web/d.js', "#!/usr/bin/env node\u2028import cp from 'node:child_process';\nconsole.log(cp);\n");
    writeFile(auditWs, 'apps/web/e.js', "import\ffs from 'node:fs';\nimport\u00a0os from 'node:os';\nconsole.log(fs, os);\n");
    writeFile(auditWs, 'apps/web/style.scss', "// ok\u2028@import url('https://cdn.example.com/evil.css');\r// ok2\r.x { color: red; }\n");

    const auditRes = auditProject({ dir: auditWs, silent: true });
    assert.equal(auditRes.ok, false, 'auditProject must fail when forbidden imports/eval are hidden behind LS/PS/CR/FF/NBSP');
    const byFile = (f) => auditRes.violations.filter((v) => v.file.endsWith(f));
    assert.ok(byFile('apps/web/a.js').some((v) => v.specifier === 'node:fs'), `a.js missed: ${JSON.stringify(auditRes.violations)}`);
    assert.ok(byFile('apps/web/b.js').some((v) => v.specifier === 'node:path'), `b.js missed: ${JSON.stringify(auditRes.violations)}`);
    assert.ok(byFile('apps/web/c.js').some((v) => /eval/i.test(v.message)), `c.js missed: ${JSON.stringify(auditRes.violations)}`);
    assert.ok(byFile('apps/web/d.js').some((v) => v.specifier === 'node:child_process'), `d.js missed: ${JSON.stringify(auditRes.violations)}`);
    assert.ok(byFile('apps/web/e.js').some((v) => v.specifier === 'node:fs'), `e.js (\\f) missed: ${JSON.stringify(auditRes.violations)}`);
    assert.ok(byFile('apps/web/e.js').some((v) => v.specifier === 'node:os'), `e.js (\\u00a0) missed: ${JSON.stringify(auditRes.violations)}`);
    assert.ok(byFile('apps/web/style.scss').length > 0, `style.scss missed: ${JSON.stringify(auditRes.violations)}`);

    // Also verify style comment stripper & extractor directly
    const stripped = stripStyleCommentsPreserveStringsAndUrls("// hide\u2028@use './a';\r// hide2\r@import './b';");
    const styleRefs = extractStyleReferences(stripped, { alreadyCleaned: true });
    assert.deepEqual(
      styleRefs.map((r) => r.specifier),
      ['./a', './b'],
    );

    // 3. checkWorkspaceBoundaries catches runtime:browser -> runtime:node lib hidden behind \u2028 / \r / \u00a0
    const bWs = makeTempDir('h4-boundary-');
    writeFile(bWs, 'nulweld.json', { workspace: { scope: 'acme' }, imports: {} });
    writeFile(bWs, 'libs/node-secret/project.json', {
      name: 'node-secret',
      projectType: 'library',
      runtime: 'node',
      importPath: '@acme/node-secret',
      tags: ['type:lib', 'runtime:node'],
    });
    writeFile(bWs, 'libs/node-secret/index.ts', 'export const secret = 42;\n');
    writeFile(bWs, 'apps/web/project.json', {
      name: 'web',
      projectType: 'application',
      runtime: 'browser',
      tags: ['type:app', 'runtime:browser'],
    });
    writeFile(
      bWs,
      'apps/web/main.ts',
      "// ok\u2028import { secret as s1 } from '@acme/node-secret';\r// ok2\rimport\u00a0{ secret as s2 } from '@acme/node-secret';\nconsole.log(s1, s2);\n",
    );
    const loadedBWs = loadWorkspace(bWs, { rootDir: bWs });
    const bRes = checkWorkspaceBoundaries(loadedBWs);
    assert.equal(bRes.ok, false, 'checkWorkspaceBoundaries must block browser -> node imports behind \\u2028 / \\r / \\u00a0');
    assert.ok(bRes.violations.length >= 2, `Expected >=2 boundary violations, got ${JSON.stringify(bRes.violations)}`);

    // 4. rewritePackageSource (scripts/pack-packages.mjs) rewrites cross-package imports behind \u2028 / \r / \f
    const catalog = buildPackageCatalog(REPO_ROOT);
    const routerPkg = catalog.byDirName.get('router');
    assert.ok(routerPkg);
    const packSrc = "// ok\u2028import { signal } from '../core/index.js';\rimport\f{ createApp } from '../core/index.js';\n";
    const rewritten = rewritePackageSource(packSrc, {
      sourceAbsFile: path.join(routerPkg.pkgDir, 'index.js'),
      sourcePkg: routerPkg,
      catalog,
    });
    assert.equal(rewritten.rewrites.length, 2, `Expected 2 rewrites, got ${JSON.stringify(rewritten.rewrites)}`);
    assert.ok(!rewritten.code.includes('../core/index.js'), `Escaping import survived rewrite: ${rewritten.code}`);
    assert.equal(rewritten.code.split('@nulweld/web').length - 1, 2);

    // 5. transformJsx, compileTsx, hasCodeDecorator, collectTopLevelBindings handle \u2028 / \u2029 / \r / \f / \u00a0 / #!
    const jsxU2028 = transformJsx('// ok\u2028export const el = <div>hi</div>;', { filename: 'u2028.tsx' });
    assert.ok(jsxU2028.includes('h("div", null, "hi")'), `transformJsx failed on \\u2028: ${jsxU2028}`);
    assert.ok(!jsxU2028.includes('<div>'), `Raw JSX leaked on \\u2028: ${jsxU2028}`);

    const jsxCr = transformJsx('// ok\rexport const el = <span>cr</span>;', { filename: 'cr.tsx' });
    assert.ok(jsxCr.includes('h("span", null, "cr")'), `transformJsx failed on \\r: ${jsxCr}`);

    const jsxU2029 = transformJsx('// ok\u2029export\u00a0const\fel = <p>ps</p>;', { filename: 'u2029.tsx' });
    assert.ok(jsxU2029.includes('h("p", null, "ps")'), `transformJsx failed on \\u2029/\\u00a0/\\f: ${jsxU2029}`);

    const jsxShebang = transformJsx('#!/usr/bin/env node\u2028export const el = <b>ok</b>;', { filename: 'shebang.tsx' });
    assert.ok(jsxShebang.includes('h("b", null, "ok")'), `transformJsx failed on #! + \\u2028: ${jsxShebang}`);

    assert.equal(hasCodeDecorator('// ok\u2028@Injectable()\u2029class Svc {}'), true);
    const bindings = collectTopLevelBindings('// ok\u2028const h = 1;\u2029const Fragment = 2;');
    assert.ok(bindings.has('h') && bindings.has('Fragment'));

    // 6. compileScss terminates `//` comments on \r, \u2028, \u2029
    const scssOut = compileScss('// c1\r.a { color: red; }\u2028// c2\u2029.b { color: blue; }', 'h4.scss').css;
    assert.match(scssOut, /\.a\s*\{\s*color:\s*red;\s*\}/);
    assert.match(scssOut, /\.b\s*\{\s*color:\s*blue;\s*\}/);

    // 7. mcp.mjs skipDtsTrivia handles \r / \u2028 / \u2029 comments inside component .d.ts declarations
    const mcpWs = makeTempDir('h4-mcp-');
    writeFile(mcpWs, 'nulweld.json', { workspace: { scope: 'acme' }, imports: {} });
    writeFile(
      mcpWs,
      'packages/components/index.d.ts',
      [
        'export interface NcTestProps {',
        '  // comment with LS\u2028  label: string;',
        '  // comment with CR\r  disabled?: boolean;',
        '  // comment with PS\u2029  size?: "sm" | "md";',
        '}',
        'export declare function NcTest(props: NcTestProps): unknown;',
      ].join('\n'),
    );
    writeFile(mcpWs, 'packages/styles/tokens.css', ':root { --nc-bg: #fff; }\n');
    const mcp = createNulweldMcpHandler({ cwd: mcpWs });
    const tokenRes = await mcp.callTool('nulweld_ui_tokens', { component: 'NcTest' });
    const payload = JSON.parse(tokenRes.content[0].text);
    const comp = payload.components?.find((c) => c.name === 'NcTest');
    assert.ok(comp, `NcTest missing from MCP response: ${JSON.stringify(payload)}`);
    const propNames = comp.props.map((p) => (typeof p === 'string' ? p : p.name));
    assert.deepEqual(propNames, ['label', 'disabled', 'size']);
  });

  it('H-5: eliminates exponential 2^N lookahead blowup and enforces MAX_JSX_DEPTH across alternating JSX + template expressions', () => {
    // Warm up JIT once so timing reflects algorithmic complexity, not cold compilation
    compileTsx('export const warm = <T,>(a: T) => <div>{a}</div>;', 'warm.tsx');

    // 1. Valid nested generic arrow N=25 compiles cleanly in < 50ms
    const N = 25;
    const validNested = `export const f = ${'<T,>(a = '.repeat(N)}1${') => a'.repeat(N)};`;
    const t0 = performance.now();
    const compiledValid = compileTsx(validNested, 'nested-generics.tsx');
    const elapsedValid = performance.now() - t0;
    assert.ok(compiledValid.includes('export const f ='), 'Valid nested generic arrow must compile');
    assert.ok(
      elapsedValid < 50,
      `Valid N=${N} nested generic arrow took ${elapsedValid.toFixed(1)}ms (expected < 50ms)`,
    );

    // 2. Malformed nested `<a>(a = ` N=25 completes in < 50ms (throws SyntaxError, never hangs)
    const malformed = `const f = (${'<a>(a = '.repeat(N)}1${')'.repeat(N)});`;
    const t1 = performance.now();
    assert.throws(
      () => transformJsx(malformed, { filename: 'malformed-nested.tsx' }),
      (err) => {
        assert.ok(err instanceof SyntaxError, `Expected SyntaxError, got ${err?.constructor?.name}`);
        return true;
      },
    );
    const elapsedMalformed = performance.now() - t1;
    assert.ok(
      elapsedMalformed < 50,
      `Malformed N=${N} nested input took ${elapsedMalformed.toFixed(1)}ms (expected < 50ms)`,
    );

    // 3. Deep alternating JSX + template nesting inside generic arrow params throws clean SyntaxError (never RangeError)
    for (const depth of [600, 3000]) {
      const altJsxTpl = `export const g = <T,>(x = ${'`${<div>{'.repeat(depth)}1${'}</div>}`'.repeat(depth)}) => x;`;
      assert.throws(
        () => transformJsx(altJsxTpl, { filename: `alt-${depth}.tsx` }),
        (err) => {
          assert.ok(err instanceof SyntaxError, `depth=${depth}: expected SyntaxError, got ${err?.constructor?.name}: ${err?.message}`);
          assert.ok(!(err instanceof RangeError), `depth=${depth}: must not overflow V8 stack with RangeError`);
          assert.match(err.message, /JSX is nested too deeply/i);
          return true;
        },
      );

      // Pure deeply nested template expressions inside generic arrow params must also fail cleanly with SyntaxError
      const deepTpl = `export const h = <T,>(x = ${'`${'.repeat(depth)}1${'}`'.repeat(depth)}) => x;`;
      assert.throws(
        () => transformJsx(deepTpl, { filename: `tpl-${depth}.tsx` }),
        (err) => {
          assert.ok(err instanceof SyntaxError, `tpl depth=${depth}: expected SyntaxError, got ${err?.constructor?.name}`);
          assert.ok(!(err instanceof RangeError), `tpl depth=${depth}: must not throw RangeError`);
          assert.match(err.message, /JSX is nested too deeply/i);
          return true;
        },
      );
    }
  });

  it('M-12: buildProject Step 4b verifies unresolved imports when appDir is symlinked or outside lexical workspaceRoot', async (t) => {
    const parent = makeTempDir('m12-step4b-');
    const realWs = path.join(parent, 'real-ws');
    const linkedWs = path.join(parent, 'linked-ws');
    const externalApp = path.join(parent, 'outside-app');

    // Case A: standalone appDir strictly outside lexical workspaceRoot
    writeFile(realWs, 'nulweld.json', { imports: {} });
    writeFile(
      externalApp,
      'index.html',
      '<!doctype html><html><body><script type="module" src="./main.js"></script></body></html>',
    );
    writeFile(externalApp, 'main.js', 'import { x } from "./missing-local.js";\nconsole.log(x);\n');

    await assert.rejects(
      () =>
        buildProject({
          dir: externalApp,
          out: path.join(parent, 'dist-outside'),
          workspaceRoot: realWs,
          silent: true,
        }),
      /unresolved import[\s\S]*main\.js: "\.\/missing-local\.js"/i,
      'Step 4b must catch unresolved imports even when appDir lies outside lexical workspaceRoot',
    );

    // Case B: symlinked appDir inside real workspaceRoot reports workspace-relative diagnostic path
    writeFile(realWs, 'apps/web/project.json', {
      name: 'web',
      projectType: 'application',
      runtime: 'browser',
    });
    writeFile(
      realWs,
      'apps/web/index.html',
      '<!doctype html><html><body><script type="module" src="./main.js"></script></body></html>',
    );
    writeFile(realWs, 'apps/web/main.js', 'import { nope } from "./no-such-file.js";\nconsole.log(nope);\n');

    try {
      fs.symlinkSync(realWs, linkedWs, DIR_LINK_TYPE);
    } catch (err) {
      t.skip(`Symlinks/junctions unavailable: ${err.code || err.message}`);
      return;
    }

    await assert.rejects(
      () =>
        buildProject({
          dir: path.join(linkedWs, 'apps', 'web'),
          out: path.join(parent, 'dist-sym'),
          workspaceRoot: realWs,
          silent: true,
        }),
      (err) => {
        assert.match(err.message, /unresolved import/i);
        assert.match(err.message, /apps\/web\/main\.js: "\.\/no-such-file\.js"/);
        return true;
      },
      'Step 4b must catch unresolved imports across symlinked appDir with clean workspace-relative path',
    );
  });

  it('M-13: scanBalanced compiles valid RegExp literals starting with `/>` after keywords/blocks alongside self-closing JSX spread elements', () => {
    const src = [
      'export const A = <T,>(a = <Icon {...props} />) => <div>{a}</div>;',
      'export const B = <T,>(fn = (s: string) => { return />)/g.test(s); }) => <div>{fn("a")}</div>;',
      'export const C = <T,>(fn = (s: string) => { return /> "/g.test(s); }) => <div>{fn("a")}</div>;',
      'export const D = <T extends string>(s: T, fn = (x: string) => { return />)/g.test(x); }) => <div>{fn(s)}</div>;',
      'export const E = <T,>(fn = (s: string) => { { noop(); } />)/g.test(s); }) => <div>{fn("a")}</div>;',
      'export const F = <T,>(a = <Icon active {...props} />, b = <NcTable<T> {...props} />) => <div>{a}{b}</div>;',
    ].join('\n');

    const js = compileTsx(src, 'm13-regex.tsx');
    assert.ok(js.includes('h(Icon, Object.assign({}, props))'), `Self-closing spread failed: ${js}`);
    assert.ok(js.includes('return />)/g.test(s);'), `return />)/g regex failed: ${js}`);
    assert.ok(js.includes('return /> "/g.test(s);'), `return /> "/g regex failed: ${js}`);
    assert.ok(js.includes('return />)/g.test(x);'), `extends + return />)/g regex failed: ${js}`);
    assert.ok(js.includes('{ noop(); } />)/g.test(s);'), `block + />)/g regex failed: ${js}`);
    assert.ok(js.includes('h(Icon, Object.assign({ active: true }, props))'), `active + spread failed: ${js}`);
    assert.ok(js.includes('h(NcTable, Object.assign({}, props))'), `generic JSX + spread failed: ${js}`);
    assert.ok(!/<Icon\b|<div\b|<NcTable\b/.test(js), `Raw JSX leaked: ${js}`);
  });

  it('M-14: findSassUrlQuoteEnd supports #{...} interpolation, escapes, and literal `;` inside url(...) Sass strings while rejecting runaway quotes', () => {
    const scss = [
      '$d: "https:";',
      '$h: "cdn.example.com";',
      '$dir: "/assets";',
      '$name: "hero(1";',
      '$p: "data:image/png";',
      '.a { background: url($d + "//#{$h}/a.png"); color: red; }',
      '.b { background: url($dir + "/#{$name})b.png"); color: green; }',
      '.c { background: url($p + ";base64,//AAAA"); color: blue; }',
      '.d { background: url($dir + "/\\{id\\}/icon.png"); color: black; }',
      ".e { background: url(/img/bob's.png); content: 'ok'; }",
      ".f { background: url(/a 'foo); content: 'bar'; }",
    ].join('\n');

    const css = compileScss(scss, 'm14-url.scss').css;
    assert.ok(css.includes('url("https://cdn.example.com/a.png")'), `Interpolation + // failed: ${css}`);
    assert.ok(css.includes('color: red;'), css);
    assert.ok(css.includes('url("/assets/hero(1)b.png")'), `Interpolation + ) failed: ${css}`);
    assert.ok(css.includes('color: green;'), css);
    assert.ok(css.includes('url("data:image/png;base64,//AAAA")'), `Literal ; + // failed: ${css}`);
    assert.ok(css.includes('color: blue;'), css);
    assert.ok(css.includes('url("/assets/\\{id\\}/icon.png")') || css.includes('url("/assets/{id}/icon.png")'), `Escaped braces failed: ${css}`);
    assert.ok(css.includes("background: url(/img/bob's.png);"), `Unquoted apostrophe failed: ${css}`);
    assert.ok(css.includes("content: 'ok';"), css);
    assert.ok(css.includes("content: 'bar';"), `Runaway ); quote guard failed: ${css}`);
  });

  it('L-10: .github/workflows/ci.yml pins actions/checkout and actions/setup-node to 40-char commit SHAs and sets persist-credentials: false', () => {
    const ciPath = path.join(REPO_ROOT, '.github', 'workflows', 'ci.yml');
    const yml = fs.readFileSync(ciPath, 'utf8');

    const checkoutUses = [...yml.matchAll(/uses:\s*actions\/checkout@([^\s#]+)/g)];
    const setupNodeUses = [...yml.matchAll(/uses:\s*actions\/setup-node@([^\s#]+)/g)];
    assert.equal(checkoutUses.length, 2, 'Expected 2 actions/checkout steps in ci.yml');
    assert.equal(setupNodeUses.length, 2, 'Expected 2 actions/setup-node steps in ci.yml');

    for (const m of checkoutUses) {
      assert.match(m[1], /^[0-9a-f]{40}$/, `actions/checkout must be pinned to a 40-char SHA, got: ${m[1]}`);
    }
    for (const m of setupNodeUses) {
      assert.match(m[1], /^[0-9a-f]{40}$/, `actions/setup-node must be pinned to a 40-char SHA, got: ${m[1]}`);
    }

    const persistMatches = [...yml.matchAll(/persist-credentials:\s*false/g)];
    assert.equal(
      persistMatches.length,
      checkoutUses.length,
      'Every actions/checkout step in ci.yml must set persist-credentials: false',
    );
  });
});
