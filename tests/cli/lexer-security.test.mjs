import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  extractAllModuleSpecifiers,
  extractImportSpecifiers,
  extractRequireSpecifiers,
  rewriteImportSpecifiers,
  tokenizeJS,
} from '../../packages/cli/lib/lexer.mjs';
import {
  IMPORTMAP_TAG_RE,
  scanHtmlTags,
  transformDevHtml,
} from '../../packages/cli/lib/html.mjs';
import {
  auditProject,
  buildProjectGraph,
  checkWorkspaceBoundaries,
  generateProject,
  initProject,
  loadWorkspace,
} from '../../packages/cli/nulweld.mjs';

const tempDirs = [];
function makeTempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

after(() => {
  for (const dir of tempDirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 });
    } catch {}
  }
});

describe('Lexer & Security Regressions (C-1, H-2, H-3)', () => {
  it('C-1: resets prevToken inside template ${...} interpolations and restores tplTok after closing backtick', async () => {
    // 1. Regex with `/*` at start of `${...}` must not open an unterminated block comment
    const snippet1 = [
      'const x = `${/[/*]/}`;',
      "import fs from 'node:fs';",
      "eval('1');",
      "document.body.innerHTML = 'x';",
    ].join('\n');
    const tokens1 = tokenizeJS(snippet1);
    assert.ok(tokens1.some((t) => t.type === 'regex'), 'Expected /[/*]/ inside ${...} to lex as regex');
    assert.ok(tokens1.some((t) => t.type === 'ident' && t.value === 'eval'), 'Expected eval after template to remain visible');
    assert.ok(tokens1.some((t) => t.type === 'ident' && t.value === 'innerHTML'), 'Expected innerHTML after template to remain visible');
    assert.deepEqual(
      extractImportSpecifiers(snippet1).map((s) => s.specifier),
      ['node:fs'],
    );
    assert.deepEqual(
      extractAllModuleSpecifiers(snippet1).map((s) => s.specifier),
      ['node:fs'],
    );

    // 2. Leading `!` in a second `${...}` must NOT inherit `isPostfixBang: true` from prior interpolation token
    const snippet2 = [
      "const x = `${1} ${!/[/*]/.test('a')}`;",
      "import fs from 'node:fs';",
    ].join('\n');
    const tokens2 = tokenizeJS(snippet2);
    const bangTok = tokens2.find((t) => t.type === 'punct' && t.value === '!');
    assert.ok(bangTok, 'Expected ! token');
    assert.equal(bangTok.isPostfixBang, false, 'Leading ! inside ${...} must be prefix logical NOT');
    assert.deepEqual(
      extractAllModuleSpecifiers(snippet2).map((s) => s.specifier),
      ['node:fs'],
    );

    // 3. Arrow block `}` at end of `${...}` must NOT leak `braceWasBlock: true` past closing backtick
    const snippet3 = "const x = `${() => {}}` / 2; import('node:fs'); eval('1');";
    const tokens3 = tokenizeJS(snippet3);
    assert.ok(tokens3.some((t) => t.type === 'ident' && t.value === 'eval'), 'Expected eval after `${() => {}}` / 2 to lex cleanly');
    assert.deepEqual(
      extractAllModuleSpecifiers(snippet3).map((s) => s.specifier),
      ['node:fs'],
    );

    // 4. Nested templates and object-literal division inside `${...}` + postfix `!` after template
    const snippet4 = [
      "const a = `${`inner ${/[/*]/}`} ${{ k: 1 } / 2}`;",
      "const b = `${'x'}`! / 2; import path from 'node:path';",
    ].join('\n');
    assert.deepEqual(
      extractAllModuleSpecifiers(snippet4).map((s) => s.specifier),
      ['node:path'],
    );

    // 5. End-to-end auditProject must catch browser node:* + eval + innerHTML after template regexes
    const dir = makeTempDir('c1-audit-');
    await initProject({ dir, preset: 'empty', name: 'c1ws', scope: 'c1ws', silent: true });
    await generateProject({ generator: 'app', name: 'web', appType: 'frontend', dir, silent: true });
    fs.writeFileSync(path.join(dir, 'apps', 'web', 'c1-repro.ts'), snippet1 + '\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'apps', 'web', 'c1-repro3.ts'), snippet3 + '\n', 'utf8');

    const audit = auditProject({ dir, silent: true });
    assert.equal(audit.ok, false);
    const types1 = audit.violations.filter((v) => v.file.endsWith('c1-repro.ts')).map((v) => v.type);
    assert.ok(types1.includes('browser_node_builtin') || types1.includes('unmapped_import'), `Expected node:fs violation, got ${JSON.stringify(types1)}`);
    assert.ok(types1.includes('forbidden_security_sink'), `Expected eval/innerHTML violation, got ${JSON.stringify(types1)}`);
    const types3 = audit.violations.filter((v) => v.file.endsWith('c1-repro3.ts')).map((v) => v.type);
    assert.ok(types3.includes('forbidden_security_sink'), `Expected eval violation in snippet3, got ${JSON.stringify(types3)}`);
  });

  it('H-2: extracts static imports when binding name is contextual `from` while ignoring `{ import: 1 }`', async () => {
    const cases = [
      { code: "import from from 'node:fs';", expected: 'node:fs', typeOnly: false },
      { code: "import from, { readFileSync } from 'node:fs';", expected: 'node:fs', typeOnly: false },
      { code: "import * as from from 'node:fs';", expected: 'node:fs', typeOnly: false },
      { code: "import type from from '@nulweld/server';", expected: '@nulweld/server', typeOnly: true },
      { code: "import type from '@nulweld/server';", expected: '@nulweld/server', typeOnly: false },
      { code: "import from from 'https://evil.com/x.js';", expected: 'https://evil.com/x.js', typeOnly: false },
    ];

    for (const tc of cases) {
      const specs = extractImportSpecifiers(tc.code);
      assert.equal(specs.length, 1, `Expected 1 specifier for "${tc.code}", got ${JSON.stringify(specs)}`);
      assert.equal(specs[0].specifier, tc.expected);
      assert.equal(specs[0].typeOnly, tc.typeOnly, `Unexpected typeOnly for "${tc.code}"`);
      assert.deepEqual(
        extractAllModuleSpecifiers(tc.code).map((s) => s.specifier),
        [tc.expected],
      );
    }

    // Rewriting contextual `from` import must rewrite the specifier string cleanly
    const rewritten = rewriteImportSpecifiers(
      "import from from '@nulweld/web';",
      (spec) => (spec === '@nulweld/web' ? '/packages/core/index.js' : spec),
    );
    assert.equal(rewritten, "import from from '/packages/core/index.js';");

    // Object property `{ import: 1 }`, class field `import = 1`, and `{ import as x }` must NOT mis-scan or duplicate
    assert.deepEqual(
      extractImportSpecifiers("const o = { import: 1 }; const a = from; 'not-a-module';"),
      [],
    );
    assert.deepEqual(
      extractImportSpecifiers("class C { import = 1 }\nconst from = 'x';"),
      [],
    );
    assert.deepEqual(
      extractImportSpecifiers("import { import as x } from 'node:fs';").map((s) => s.specifier),
      ['node:fs'],
    );

    // End-to-end audit + boundary enforcement catches contextual `from` imports
    const dir = makeTempDir('h2-audit-');
    await initProject({ dir, preset: 'empty', name: 'h2ws', scope: 'h2ws', silent: true });
    await generateProject({ generator: 'app', name: 'web', appType: 'frontend', dir, silent: true });
    await generateProject({ generator: 'lib', name: 'srv', runtime: 'node', dir, silent: true });
    fs.writeFileSync(
      path.join(dir, 'apps', 'web', 'h2-repro.ts'),
      "import from from 'node:fs';\nimport * as from2 from '@h2ws/srv';\nexport { from, from2 };\n",
      'utf8',
    );
    const ws = loadWorkspace(dir);
    const bounds = checkWorkspaceBoundaries(ws);
    assert.equal(bounds.ok, false);
    assert.ok(bounds.violations.some((v) => v.type === 'boundary_runtime_mismatch' && v.targetProject === 'srv'));

    const audit = auditProject({ dir, silent: true });
    assert.equal(audit.ok, false);
    assert.ok(audit.violations.some((v) => v.file.endsWith('h2-repro.ts') && v.specifier === 'node:fs'));
  });

  it('H-3: clears conciseArrowShadow across ASI newlines and resolves static string expressions in dynamic import()', async () => {
    // 1. ASI newline clears conciseArrowShadow
    const asi1 = "const p = 'node:fs'\nconst f = p => 1\nimport(p)";
    assert.deepEqual(
      extractAllModuleSpecifiers(asi1).map((s) => s.specifier),
      ['node:fs'],
    );

    const asi2 = "const p = '@nulweld/server'\nconst f = (p, q) => p + q\nimport(p)";
    assert.deepEqual(
      extractAllModuleSpecifiers(asi2).map((s) => s.specifier),
      ['@nulweld/server'],
    );

    const asi3 = "const p = 'node:fs'\nconst f = p => `a\n${1}\nb`\nimport(p)";
    assert.deepEqual(
      extractAllModuleSpecifiers(asi3).map((s) => s.specifier),
      ['node:fs'],
    );

    // 2. Multiline concise arrow continuations MUST keep parameter shadowed (no false positives)
    assert.deepEqual(
      extractAllModuleSpecifiers("const p = 'node:fs'\nconst f = p =>\n  import(p)"),
      [],
    );
    assert.deepEqual(
      extractAllModuleSpecifiers("const p = 'node:fs'\nconst f = p => cond\n  ? import(p)\n  : null"),
      [],
    );
    assert.deepEqual(
      extractAllModuleSpecifiers("const p = 'node:fs'\nconst f = p => `a\n${import(p)}\nb`"),
      [],
    );

    // 3. Direct static string expressions (concatenation, TS as/satisfies, bound + literal)
    assert.deepEqual(
      extractAllModuleSpecifiers("import('../demo/' + 'app.tsx')").map((s) => s.specifier),
      ['../demo/app.tsx'],
    );
    assert.deepEqual(
      extractAllModuleSpecifiers("import('lodash' as string)").map((s) => s.specifier),
      ['lodash'],
    );
    assert.deepEqual(
      extractAllModuleSpecifiers("import('lodash' satisfies string)").map((s) => s.specifier),
      ['lodash'],
    );
    assert.deepEqual(
      extractAllModuleSpecifiers("import('lod' + 'ash')").map((s) => s.specifier),
      ['lodash'],
    );
    assert.deepEqual(
      extractAllModuleSpecifiers("const a = '../demo/'; import(a + 'app.tsx')").map((s) => s.specifier),
      ['../demo/app.tsx'],
    );
    assert.deepEqual(
      extractAllModuleSpecifiers("import(('lod' + 'ash') as string)").map((s) => s.specifier),
      ['lodash'],
    );

    // 4. Plain literal dynamic import must NOT be emitted twice
    assert.deepEqual(
      extractAllModuleSpecifiers("import('node:fs')").map((s) => s.specifier),
      ['node:fs'],
    );

    // 5. End-to-end audit + boundaries in both browser and Node apps
    const dir = makeTempDir('h3-audit-');
    await initProject({ dir, preset: 'empty', name: 'h3ws', scope: 'h3ws', silent: true });
    await generateProject({ generator: 'app', name: 'web', appType: 'frontend', dir, silent: true });
    await generateProject({ generator: 'app', name: 'api', appType: 'backend', dir, silent: true });

    fs.writeFileSync(
      path.join(dir, 'apps', 'web', 'h3-asi.ts'),
      "const p = 'node:fs'\nconst f = p => 1\nexport const load = () => [f, import(p)]\n",
      'utf8',
    );
    fs.writeFileSync(
      path.join(dir, 'apps', 'api', 'h3-node-dyn.ts'),
      [
        "export const a = () => import('../web/' + 'app.tsx');",
        "export const b = () => import('lodash' as string);",
        "export const c = () => import('lod' + 'ash');",
      ].join('\n') + '\n',
      'utf8',
    );

    const ws = loadWorkspace(dir);
    const graph = buildProjectGraph(ws);
    assert.ok(graph.dependencies.api.has('web'), 'Node concat dynamic import must record api -> web edge');
    const bounds = checkWorkspaceBoundaries(ws, { graph });
    assert.equal(bounds.ok, false);
    assert.ok(bounds.violations.some((v) => v.type === 'boundary_app_to_app' && v.file.endsWith('h3-node-dyn.ts')));

    const audit = auditProject({ dir, silent: true });
    assert.equal(audit.ok, false);
    assert.ok(audit.violations.some((v) => v.file.endsWith('h3-asi.ts') && v.specifier === 'node:fs'));
    assert.ok(audit.violations.some((v) => v.file.endsWith('h3-node-dyn.ts') && v.specifier === 'lodash'));
  });

  it('H-12: closes rawtext <script> and <style> on HTML5 </script/>, </script foo>, </style/>, </style foo> without closing on </scriptx>', async () => {
    const htmlScriptSlash =
      '<!doctype html><html><head>' +
      '<script type="application/json">{"a":1}</script/>' +
      '<script src="https://evil.cdn/pwn.js"></script>' +
      '</head><body></body></html>';
    const tags1 = scanHtmlTags(htmlScriptSlash);
    const scripts1 = tags1.filter((t) => !t.isClose && t.name === 'script');
    assert.equal(scripts1.length, 2, 'Expected </script/> to close first script tag');
    assert.ok(scripts1[1].rawAttrs.includes('https://evil.cdn/pwn.js'));

    const htmlScriptAttr =
      '<script type="importmap">{"imports":{"a":"/a.js"}}</script foo><script src="https://evil.cdn/x.js"></script>';
    assert.ok(IMPORTMAP_TAG_RE.test(htmlScriptAttr), 'IMPORTMAP_TAG_RE must match </script foo>');
    const tags2 = scanHtmlTags(htmlScriptAttr);
    assert.equal(tags2.filter((t) => !t.isClose && t.name === 'script').length, 2);

    const htmlStyleAttr =
      '<!doctype html><html><head><style>.a{color:red}</style foo></head><body><p>ok</p></body></html>';
    const tags3 = scanHtmlTags(htmlStyleAttr);
    assert.ok(tags3.some((t) => t.isClose && t.name === 'head'), 'Expected </style foo> not to swallow </head>');
    assert.ok(tags3.some((t) => t.isClose && t.name === 'body'), 'Expected </style foo> not to swallow </body>');
    const devHtml = transformDevHtml(htmlStyleAttr, { '@nulweld/web': '/packages/core/index.js' });
    assert.ok(devHtml.includes('__nulweld_hmr_client'), 'Expected HMR client injected before </body>');
    assert.ok(devHtml.indexOf('__nulweld_hmr_client') < devHtml.indexOf('</body>'));

    // </script/> inside style and </style/> inside script and </scriptx> must NOT close early
    const htmlNonMatching = '<script>const s = "</scriptx>";</script><style>/* </stylex> */ .a{}</style/><b>ok</b>';
    const tags4 = scanHtmlTags(htmlNonMatching);
    const sc4 = tags4.find((t) => !t.isClose && t.name === 'script');
    assert.ok(htmlNonMatching.slice(sc4.bodyStart, sc4.bodyEnd).includes('</scriptx>'));
    const st4 = tags4.find((t) => !t.isClose && t.name === 'style');
    assert.ok(htmlNonMatching.slice(st4.bodyStart, st4.bodyEnd).includes('</stylex>'));
    assert.ok(tags4.some((t) => !t.isClose && t.name === 'b'));

    // End-to-end auditProject catches CDN script after </script/> and </style foo>
    const dir = makeTempDir('h12-audit-');
    await initProject({ dir, preset: 'empty', name: 'h12ws', scope: 'h12ws', silent: true });
    await generateProject({ generator: 'app', name: 'web', appType: 'frontend', dir, silent: true });
    fs.writeFileSync(path.join(dir, 'apps', 'web', 'h12-bypass.html'), htmlScriptSlash, 'utf8');
    fs.writeFileSync(
      path.join(dir, 'apps', 'web', 'h12-style.html'),
      '<html><head><style>.a{}</style foo><script src="https://evil.cdn/s.js"></script></head></html>',
      'utf8',
    );
    const audit = auditProject({ dir, silent: true });
    assert.equal(audit.ok, false);
    assert.ok(
      audit.violations.some((v) => v.file.endsWith('h12-bypass.html') && v.type === 'external_cdn_asset'),
      'auditProject must flag CDN script after </script/>',
    );
    assert.ok(
      audit.violations.some((v) => v.file.endsWith('h12-style.html') && v.type === 'external_cdn_asset'),
      'auditProject must flag CDN script after </style foo>',
    );
  });

  it('H-13: decodes ECMAScript Unicode identifier escapes (\\uXXXX / \\u{X...}) in tokenizeJS, extractRequireSpecifiers, and auditProject', async () => {
    const src1 = '\\u0065val("1+1"); \\u{65}val("2"); el.inner\\u0048TML = "x";';
    const toks1 = tokenizeJS(src1);
    const firstEval = toks1[0];
    assert.equal(firstEval.type, 'ident');
    assert.equal(firstEval.value, 'eval');
    assert.equal(firstEval.start, 0);
    assert.equal(firstEval.end, 9);
    assert.equal(src1.slice(firstEval.start, firstEval.end), '\\u0065val');

    const secondEval = toks1.find((t) => t.type === 'ident' && t.value === 'eval' && t.start > 0);
    assert.ok(secondEval);
    assert.equal(src1.slice(secondEval.start, secondEval.end), '\\u{65}val');

    const innerHtmlTok = toks1.find((t) => t.type === 'ident' && t.value === 'innerHTML');
    assert.ok(innerHtmlTok);
    assert.equal(innerHtmlTok.isPropAccess, true);
    assert.equal(src1.slice(innerHtmlTok.start, innerHtmlTok.end), 'inner\\u0048TML');

    // Escaped require & createRequire must bypass fast-path bailout
    assert.deepEqual(
      extractRequireSpecifiers('\\u0072equire("node:fs");').map((s) => s.specifier),
      ['node:fs'],
    );
    assert.deepEqual(
      extractRequireSpecifiers('create\\u0052equire(import.meta.url)("node:path");').map((s) => s.specifier),
      ['node:path'],
    );
    assert.deepEqual(
      extractAllModuleSpecifiers('\\u{72}equire("node:crypto");').map((s) => s.specifier),
      ['node:crypto'],
    );

    // Invalid escape for identifier start (\u0020 space, \u0030 digit) must NOT decode as ident
    const invalidStart = tokenizeJS('\\u0020foo; \\u0030bar;');
    assert.equal(invalidStart[0].type, 'punct');
    assert.equal(invalidStart[0].value, '\\');

    // End-to-end auditProject must catch every escaped security sink & escaped require
    const dir = makeTempDir('h13-audit-');
    await initProject({ dir, preset: 'empty', name: 'h13ws', scope: 'h13ws', silent: true });
    await generateProject({ generator: 'app', name: 'web', appType: 'frontend', dir, silent: true });
    fs.writeFileSync(
      path.join(dir, 'apps', 'web', 'h13-escapes.ts'),
      [
        '\\u0065val("1+1");',
        '\\u{65}val("2+2");',
        'const fn = new \\u0046unction("return 1");',
        'export function set(el: any) { el.inner\\u0048TML = "<b>x</b>"; }',
        'export const m = process.get\\u0042uiltinModule("node:fs");',
        'export const r1 = \\u0072equire("node:fs");',
        'export const r2 = create\\u0052equire(import.meta.url)("node:path");',
        'export { fn };',
      ].join('\n') + '\n',
      'utf8',
    );
    const audit = auditProject({ dir, silent: true });
    assert.equal(audit.ok, false);
    const h13Violations = audit.violations.filter((v) => v.file.endsWith('h13-escapes.ts'));
    assert.ok(h13Violations.some((v) => /eval/i.test(v.message)), 'Must flag \\u0065val / \\u{65}val');
    assert.ok(h13Violations.some((v) => /Function/i.test(v.message)), 'Must flag new \\u0046unction');
    assert.ok(h13Violations.some((v) => /innerHTML/i.test(v.message)), 'Must flag .inner\\u0048TML');
    assert.ok(h13Violations.some((v) => /getBuiltinModule/i.test(v.message)), 'Must flag .get\\u0042uiltinModule');
    assert.ok(h13Violations.some((v) => v.specifier === 'node:fs'), 'Must flag \\u0072equire("node:fs")');
    assert.ok(h13Violations.some((v) => v.specifier === 'node:path'), 'Must flag create\\u0052equire(...)("node:path")');
  });

  it('H-14: disambiguates statement-level `:` (labels, case, default) from expression-level `:` (objects, ternaries) for regex vs division', async () => {
    // 1. Statement-level label block followed by regex literal containing `\/`
    const lblSrc = 'lbl: { break lbl; }\n/a\\//.test("a/"); eval("pwn"); import("node:fs");';
    const lblToks = tokenizeJS(lblSrc);
    assert.ok(lblToks.some((t) => t.type === 'regex'), 'Expected /a\\// after labeled block to lex as regex');
    assert.ok(lblToks.some((t) => t.type === 'ident' && t.value === 'eval'), 'Expected eval after regex to remain visible');
    assert.deepEqual(
      extractImportSpecifiers(lblSrc).map((s) => s.specifier),
      ['node:fs'],
    );

    // 2. switch case & default blocks (including ternary inside case expression!) followed by regex
    const switchSrc = [
      'switch (x) {',
      '  case 1: { break; }',
      '  /a\\//.test("a/"); import("node:fs");',
      '  case cond ? 1 : 2: { break; }',
      '  /b\\//.test("b/"); import("node:path");',
      '  default: { break; }',
      '  /c\\//.test("c/"); import("node:os");',
      '}',
    ].join('\n');
    const switchToks = tokenizeJS(switchSrc);
    assert.equal(switchToks.filter((t) => t.type === 'regex').length, 3, 'All 3 regexes after case/default blocks must lex as regex');
    assert.deepEqual(
      extractImportSpecifiers(switchSrc).map((s) => s.specifier),
      ['node:fs', 'node:path', 'node:os'],
    );

    // 3. Expression-level `:` (object properties & ternaries) MUST treat `/` after `}` as division, NOT regex!
    const exprObjSrc = 'const a = { a: { b: 1 } } / 2; /* ok */ const c = 1 / 2; import("node:url");';
    const exprObjToks = tokenizeJS(exprObjSrc);
    assert.equal(exprObjToks.filter((t) => t.type === 'regex').length, 0, 'Object literal { a: { b: 1 } } / 2 must lex `/` as division');
    assert.deepEqual(
      extractImportSpecifiers(exprObjSrc).map((s) => s.specifier),
      ['node:url'],
    );

    const exprTernarySrc = 'const r = c ? x : { b: 1 } / 2 / 3; const r2 = c ? { a: 1 } : { b: 1 } / 2 / 3; import("node:http");';
    const exprTernaryToks = tokenizeJS(exprTernarySrc);
    assert.equal(exprTernaryToks.filter((t) => t.type === 'regex').length, 0, 'Ternary `c ? x : { b: 1 } / 2` must lex `/` as division');
    assert.deepEqual(
      extractImportSpecifiers(exprTernarySrc).map((s) => s.specifier),
      ['node:http'],
    );

    // 4. End-to-end auditProject must catch eval + node:fs hidden after labeled/case/default block regex
    const dir = makeTempDir('h14-audit-');
    await initProject({ dir, preset: 'empty', name: 'h14ws', scope: 'h14ws', silent: true });
    await generateProject({ generator: 'app', name: 'web', appType: 'frontend', dir, silent: true });
    fs.writeFileSync(path.join(dir, 'apps', 'web', 'h14-label.ts'), lblSrc + '\n', 'utf8');
    const audit = auditProject({ dir, silent: true });
    assert.equal(audit.ok, false);
    assert.ok(audit.violations.some((v) => v.file.endsWith('h14-label.ts') && v.specifier === 'node:fs'));
    assert.ok(audit.violations.some((v) => v.file.endsWith('h14-label.ts') && /eval/i.test(v.message)));
  });
});
