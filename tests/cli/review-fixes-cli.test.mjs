import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  IMPORTMAP_TAG_RE,
  scanHtmlTags,
  transformDevHtml,
} from '../../packages/cli/lib/html.mjs';
import {
  extractAllModuleSpecifiers,
  extractRequireSpecifiers,
  tokenizeJS,
} from '../../packages/cli/lib/lexer.mjs';
import { minifyJs } from '../../packages/cli/lib/minify.mjs';
import { compileTsx } from '../../packages/cli/tsx-compiler.mjs';
import { compileScss } from '../../packages/cli/scss-compiler.mjs';
import {
  auditProject,
  buildProject,
  buildProjectGraph,
  checkWorkspaceBoundaries,
  computeTaskHash,
  dbGenerate,
  generateProject,
  initConsumerAi,
  initProject,
  loadWorkspace,
  runTarget,
  startBackendServer,
  startDevServer,
  startWorkspaceDev,
} from '../../packages/cli/nulweld.mjs';
import { packPackages } from '../../scripts/pack-packages.mjs';
import { createDemoServer, startDemoServer } from '../../scripts/serve-demo.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '../..');
const CLI_ENTRY = path.join(REPO_ROOT, 'packages', 'cli', 'nulweld.mjs');
const DIR_LINK_TYPE = process.platform === 'win32' ? 'junction' : 'dir';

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

after(() => {
  for (const dir of tempDirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 });
    } catch {}
  }
});

describe('CLI & Packaging Review Fixes (H-11..H-14, M-16..M-23, L-10..L-12)', () => {
  it('H-11: handles HTML5 abrupt-closing comments (<!-->, <!--->), --!>, strict tag-open alpha, and ASCII whitespace in rawtext end tags', async () => {
    // 1. Abrupt-closing comments & `--!>` terminator
    const abrupt1 = '<!--><script src="https://evil.cdn/a.js"></script>';
    const abrupt2 = '<!---><script src="https://evil.cdn/b.js"></script>';
    const bangEnd = '<!-- comment --!><script src="https://evil.cdn/c.js"></script>';
    for (const [label, html] of [
      ['<!-->', abrupt1],
      ['<!--->', abrupt2],
      ['--!>', bangEnd],
    ]) {
      const tags = scanHtmlTags(html);
      const scripts = tags.filter((t) => !t.isClose && t.name === 'script');
      assert.equal(scripts.length, 1, `Expected <script> after ${label} to be scanned`);
      assert.match(scripts[0].rawAttrs, /https:\/\/evil\.cdn\//);
    }

    // 2. Non-tag `< script>` (post-`<` whitespace) must NOT open a rawtext <script> swallowing following tags
    const wsOpen = '< script><script src="https://evil.cdn/d.js"></script>';
    const wsTags = scanHtmlTags(wsOpen);
    const wsScripts = wsTags.filter((t) => !t.isClose && t.name === 'script');
    assert.equal(wsScripts.length, 1, '< script> must not be parsed as <script>');
    assert.match(wsScripts[0].rawAttrs, /https:\/\/evil\.cdn\/d\.js/);

    // 3. Non-ASCII whitespace (`\u00a0`) must NOT close rawtext `<script>` or match IMPORTMAP_TAG_RE
    const nbspClose =
      '<script>const x = "</script\u00a0>"; eval("pwn");</script><p>ok</p>';
    const nbspTags = scanHtmlTags(nbspClose);
    const nbspScript = nbspTags.find((t) => !t.isClose && t.name === 'script');
    assert.ok(nbspScript, 'Expected <script> tag');
    assert.ok(
      nbspClose.slice(nbspScript.bodyStart, nbspScript.bodyEnd).includes('eval("pwn")'),
      'Expected </script\\u00a0> NOT to prematurely terminate <script> rawtext body',
    );
    const nbspImportMap =
      '<script type="importmap">{"imports":{"a":"/a.js"}}</script\u00a0><script>1</script>';
    const m = IMPORTMAP_TAG_RE.exec(nbspImportMap);
    assert.ok(m, 'IMPORTMAP_TAG_RE matches real </script>');
    assert.ok(
      m[2].includes('</script\u00a0>'),
      'IMPORTMAP_TAG_RE must not terminate on non-ASCII \\u00a0 whitespace',
    );

    // 4. End-to-end auditProject catches CDN scripts hidden behind all H-11 HTML5 differentials
    const ws = makeTempDir('h11-audit-');
    await initProject({ dir: ws, preset: 'empty', name: 'h11ws', scope: 'h11ws', silent: true });
    await generateProject({ generator: 'app', name: 'web', appType: 'frontend', dir: ws, silent: true });
    writeFile(ws, 'apps/web/h11-abrupt.html', `<!doctype html><html><head>${abrupt1}${abrupt2}${bangEnd}${wsOpen}</head></html>`);
    writeFile(ws, 'apps/web/h11-nbsp.html', `<!doctype html><html><body>${nbspClose}</body></html>`);

    const audit = auditProject({ dir: ws, silent: true });
    assert.equal(audit.ok, false);
    const abruptHits = audit.violations.filter((v) => v.file.endsWith('h11-abrupt.html') && v.type === 'external_cdn_asset');
    assert.equal(abruptHits.length, 4, `Expected all 4 CDN scripts detected, got ${JSON.stringify(abruptHits)}`);
    const nbspHits = audit.violations.filter((v) => v.file.endsWith('h11-nbsp.html') && v.type === 'forbidden_security_sink');
    assert.ok(nbspHits.length >= 1, `Expected eval inside <script> after </script\\u00a0> to be caught, got ${JSON.stringify(nbspHits)}`);
  });

  it('H-12: disambiguates `?.5` ternary and `function(){}/2` / `class{}/2` expressions in both lexer and minifyJs', async () => {
    // 1. `?.5` ternary: `?` followed by `.5` is NOT optional chaining `?.`
    const ternarySrc = 'const x = c?.5:{a:1}/2; eval("pwn"); import("node:fs"); const tail = "a // b";';
    const ternaryToks = tokenizeJS(ternarySrc);
    assert.ok(ternaryToks.some((t) => t.type === 'punct' && t.value === '?'), 'Expected `?` token for `c?.5`');
    assert.ok(!ternaryToks.some((t) => t.type === 'punct' && t.value === '?.'), 'Must NOT lex `?.5` as `?.`');
    assert.ok(ternaryToks.some((t) => t.type === 'ident' && t.value === 'eval'), 'eval after `?.5` ternary must remain visible');
    assert.deepEqual(extractAllModuleSpecifiers(ternarySrc).map((s) => s.specifier), ['node:fs']);

    // 2. Function and class expressions followed by `/` are division, NOT regex literals
    const exprCases = [
      'const a = function(){}/2; eval("pwn1"); const s = "keep // me";',
      'const b = async function* gen(x = {}){ return x; }/2; eval("pwn2"); const s = "keep // me";',
      'const c = (function named(){})/2; eval("pwn3"); const s = "keep // me";',
      'const d = class{}/2; eval("pwn4"); const s = "keep // me";',
      'const e = class Sub extends Base { m(){} }/2; eval("pwn5"); const s = "keep // me";',
      'export const f = () => function(){}/2; eval("pwn6"); const s = "keep // me";',
      'export const g = () => class extends mixin({k:1}){}/2; eval("pwn7"); const s = "keep // me";',
    ];
    for (const src of exprCases) {
      const toks = tokenizeJS(src);
      assert.ok(
        toks.some((t) => t.type === 'ident' && t.value === 'eval'),
        `Lexer swallowed eval after expression division in: ${src}`,
      );
      assert.ok(
        !toks.some((t) => t.type === 'regex'),
        `Lexer misread division as regex in: ${src}`,
      );
      const min = minifyJs(src);
      assert.ok(
        min.includes('"keep // me"'),
        `minifyJs corrupted trailing string literal in: ${src}\nGot: ${min}`,
      );
    }

    // 3. Function & class DECLARATIONS followed by `/re/` MUST still lex as regex!
    const declCases = [
      'function decl() {}\n/a\\//.test("a/"); eval("afterDecl");',
      'class Decl {}\n/b\\//.test("b/"); eval("afterClassDecl");',
      'export default function() {}\n/c\\//.test("c/"); eval("afterDefaultFn");',
      'export default class {}\n/d\\//.test("d/"); eval("afterDefaultCls");',
    ];
    for (const src of declCases) {
      const toks = tokenizeJS(src);
      assert.ok(toks.some((t) => t.type === 'regex'), `Expected regex after declaration in: ${src}`);
      assert.ok(toks.some((t) => t.type === 'ident' && t.value === 'eval'), `Expected eval visible after regex in: ${src}`);
    }

    // 4. minifyJs preserves string after `?.5` ternary too
    const minTernary = minifyJs('export const r = c?.5:{a:1}/2; export const s = "http://ok // keep";');
    assert.ok(minTernary.includes('"http://ok // keep"'), `minifyJs corrupted string after ?.5 ternary: ${minTernary}`);

    // 5. End-to-end auditProject catches eval hidden after `?.5`, `function(){}/2`, and `class{}/2`
    const ws = makeTempDir('h12-lex-audit-');
    await initProject({ dir: ws, preset: 'empty', name: 'h12lex', scope: 'h12lex', silent: true });
    await generateProject({ generator: 'app', name: 'web', appType: 'frontend', dir: ws, silent: true });
    writeFile(ws, 'apps/web/repro-h12.js', [
      'export const a = (c) => c?.5:{k:1}/2; eval("1") / 2;',
      'export const b = function(){}/2; eval("2") / 2;',
      'export const c = class{}/2; eval("3") / 2;',
    ].join('\n') + '\n');
    const audit = auditProject({ dir: ws, silent: true });
    assert.equal(audit.ok, false);
    const hits = audit.violations.filter((v) => v.file.endsWith('repro-h12.js') && v.type === 'forbidden_security_sink');
    assert.ok(hits.length >= 3, `Expected all 3 eval() calls caught, got ${JSON.stringify(hits)}`);
  });

  it('H-13: auditProject validates nested per-app nulweld.json files and buildProject rejects external import map URLs', async () => {
    const ws = makeTempDir('h13-nested-');
    await initProject({ dir: ws, preset: 'empty', name: 'h13ws', scope: 'h13ws', silent: true });
    await generateProject({ generator: 'app', name: 'web', appType: 'frontend', dir: ws, silent: true });
    await generateProject({ generator: 'app', name: 'broken', appType: 'frontend', dir: ws, silent: true });

    // Nested per-app nulweld.json with external CDN URLs (exact + trailing-slash prefix + scoped)
    writeFile(ws, 'apps/web/nulweld.json', {
      imports: {
        'evil-exact': 'https://cdn.evil.example/evil.js',
        'evil-prefix/': 'https://cdn.evil.example/pkg/',
        'evil-proto/': '//cdn.evil.example/proto/',
      },
      scopes: {
        '/app/': {
          'evil-scoped': 'https://unpkg.com/pkg/index.js',
        },
      },
    });
    // Malformed nested nulweld.json
    writeFile(ws, 'apps/broken/nulweld.json', '{ not valid json');

    const audit = auditProject({ dir: ws, silent: true });
    assert.equal(audit.ok, false);
    const webViolations = audit.violations.filter((v) => v.file === 'apps/web/nulweld.json');
    assert.ok(
      webViolations.some((v) => v.type === 'external_importmap_url' && v.specifier === 'https://cdn.evil.example/evil.js'),
      `Expected nested external_importmap_url for evil-exact, got ${JSON.stringify(webViolations)}`,
    );
    assert.ok(
      webViolations.some((v) => v.type === 'external_importmap_url' && v.specifier === 'https://cdn.evil.example/pkg/'),
      `Expected nested external_importmap_url for evil-prefix/, got ${JSON.stringify(webViolations)}`,
    );
    assert.ok(
      webViolations.some((v) => v.type === 'external_importmap_url' && v.specifier === '//cdn.evil.example/proto/'),
      `Expected nested external_importmap_url for evil-proto/, got ${JSON.stringify(webViolations)}`,
    );
    assert.ok(
      webViolations.some((v) => v.type === 'external_importmap_url' && v.specifier === 'https://unpkg.com/pkg/index.js'),
      `Expected nested external_importmap_url for evil-scoped, got ${JSON.stringify(webViolations)}`,
    );
    assert.ok(
      audit.violations.some((v) => v.file === 'apps/broken/nulweld.json' && v.type === 'invalid_manifest'),
      `Expected invalid_manifest for malformed nested nulweld.json, got ${JSON.stringify(audit.violations)}`,
    );

    // builder.mjs must reject external URLs (including trailing-slash prefixes) rather than emitting them into dist/index.html
    const outDir = path.join(ws, 'dist-h13-evil');
    await assert.rejects(
      () => buildProject({ dir: path.join(ws, 'apps', 'web'), out: outDir, workspaceRoot: ws, silent: true }),
      /external|cdn|import\s*map|url/i,
    );
  });

  it('H-14: buildProjectGraph and checkWorkspaceBoundaries traverse intra-workspace symlinked/junctioned directories with cycle & containment guards', async () => {
    const parent = makeTempDir('h14-graph-');
    const ws = path.join(parent, 'ws');
    const outsideDir = path.join(parent, 'outside');
    fs.mkdirSync(ws, { recursive: true });
    writeFile(outsideDir, 'secret.ts', "import '@h14ws/srv';\nexport const x = 1;\n");

    await initProject({ dir: ws, preset: 'empty', name: 'h14ws', scope: 'h14ws', silent: true });
    await generateProject({ generator: 'app', name: 'web', appType: 'frontend', dir: ws, silent: true });
    await generateProject({ generator: 'lib', name: 'srv', runtime: 'node', dir: ws, silent: true });

    // Create an intra-workspace directory containing a file importing the node-only lib `@h14ws/srv`
    const hiddenDir = path.join(ws, 'shared-sneaky');
    writeFile(hiddenDir, 'sneak.ts', "import * as srv from '@h14ws/srv';\nexport const leaked = srv;\n");

    // Link it into `apps/web/linked` via Windows junction (no elevation required) / POSIX symlink
    fs.symlinkSync(hiddenDir, path.join(ws, 'apps', 'web', 'linked'), DIR_LINK_TYPE);
    // Also create a cyclic junction back to `apps/web` to verify active-ancestor cycle termination
    fs.symlinkSync(path.join(ws, 'apps', 'web'), path.join(ws, 'apps', 'web', 'loop'), DIR_LINK_TYPE);
    // Also create an escaping junction outside the workspace root (must be ignored safely!)
    fs.symlinkSync(outsideDir, path.join(ws, 'apps', 'web', 'escape-out'), DIR_LINK_TYPE);

    const workspace = loadWorkspace(ws);
    const graph = buildProjectGraph(workspace);
    assert.ok(
      graph.dependencies.web.has('srv'),
      `Expected graph.dependencies.web to include 'srv' via junction, got ${JSON.stringify([...graph.dependencies.web])}`,
    );
    assert.ok(
      !graph.importEdges.some((e) => e.file.includes('escape-out')),
      'Escaping junction outside workspace root must NOT be traversed',
    );

    const bounds = checkWorkspaceBoundaries(workspace, { graph });
    assert.equal(bounds.ok, false, 'Boundary check must fail when browser app links node-lib importer via junction');
    assert.ok(
      bounds.violations.some((v) => v.type === 'boundary_runtime_mismatch' && v.project === 'web' && v.targetProject === 'srv'),
      `Expected boundary_runtime_mismatch for web -> srv, got ${JSON.stringify(bounds.violations)}`,
    );
  });

  it('M-16: minifyJs supports ECMAScript Unicode identifier escapes (\\uXXXX and \\u{X...}) verbatim without corrupting subsequent division/strings', () => {
    const src = 'export const a\\u{24} = 10; export const \\u0062 = a\\u{24} / 2; export const msg = "keep // slashes /* untouched */";';
    const min = minifyJs(src);
    assert.ok(min.includes('a\\u{24}'), `Expected raw escape a\\u{24} preserved verbatim, got:\n${min}`);
    assert.ok(min.includes('\\u0062'), `Expected raw escape \\u0062 preserved verbatim, got:\n${min}`);
    assert.ok(
      min.includes('"keep // slashes /* untouched */"'),
      `Expected string after a\\u{24} / 2 preserved intact, got:\n${min}`,
    );
  });

  it('M-17: auditProject blocks Function aliasing, bare/globalThis require aliasing, and unverified browser import(ident) bindings without repo false positives', async () => {
    const ws = makeTempDir('m17-audit-');
    await initProject({ dir: ws, preset: 'empty', name: 'm17ws', scope: 'm17ws', silent: true });
    await generateProject({ generator: 'app', name: 'web', appType: 'frontend', dir: ws, silent: true });

    // 1. Function aliasing bypasses
    writeFile(ws, 'apps/web/fn-alias.js', [
      'const F = Function;',
      'const [F2] = [Function];',
      'const obj = { ctor: Function };',
      'export const run = () => [F, F2, obj, Function.prototype.constructor("return 1")];',
    ].join('\n') + '\n');

    // 2. Bare & globalThis require aliasing in browser file
    writeFile(ws, 'apps/web/req-alias.js', [
      'const r1 = require;',
      'const r2 = globalThis.require;',
      'const r3 = window["require"];',
      'export const load = () => [r1("node:fs"), r2, r3];',
    ].join('\n') + '\n');

    // 3. Unverified browser dynamic import(ident) bypasses
    writeFile(ws, 'apps/web/dyn-destructure.js', 'const [m] = ["node:fs"]; export const f = () => import(m);\n');
    writeFile(ws, 'apps/web/dyn-obj-destructure.js', 'const { m } = { m: "node:fs" }; export const f = () => import(m);\n');
    writeFile(ws, 'apps/web/dyn-member.js', 'const o = { m: "node:fs" }; const m = o.m; export const f = () => import(m);\n');
    writeFile(ws, 'apps/web/dyn-default-param.js', 'export function f(m = "node:fs") { return import(m); }\n');
    writeFile(ws, 'apps/web/dyn-nonliteral.js', 'const m = ["node:", "fs"].join(""); export const f = () => import(m);\n');

    // 4. Legitimate usages MUST NOT false-positive
    writeFile(ws, 'apps/web/legit-m17.ts', [
      'export function walkProto(ctor: Function): boolean {',
      '  let cur: unknown = ctor;',
      '  while (typeof cur === "function" && cur !== Function.prototype) {',
      '    cur = Object.getPrototypeOf(cur);',
      '  }',
      '  return ctor instanceof Function;',
      '}',
      'const SAFE_LOCAL = "./legit-m17.ts";',
      'export const loadSafe = () => import(SAFE_LOCAL);',
      'export const loadParam = (url: string) => import(url);',
    ].join('\n') + '\n');

    // Also verify extractRequireSpecifiers catches aliased `const r = require; r('node:fs')`
    assert.deepEqual(
      extractRequireSpecifiers("const r = require; r('node:fs');").map((s) => s.specifier),
      ['node:fs'],
    );

    const audit = auditProject({ dir: ws, silent: true });
    assert.equal(audit.ok, false);
    const byFile = new Map();
    for (const v of audit.violations) {
      if (!byFile.has(v.file)) byFile.set(v.file, []);
      byFile.get(v.file).push(v);
    }

    assert.ok(
      (byFile.get('apps/web/fn-alias.js') || []).filter((v) => v.type === 'forbidden_security_sink').length >= 4,
      `Expected Function aliases & Function.prototype.constructor flagged, got ${JSON.stringify(byFile.get('apps/web/fn-alias.js'))}`,
    );
    assert.ok(
      (byFile.get('apps/web/req-alias.js') || []).filter((v) => v.type === 'browser_node_builtin').length >= 3,
      `Expected require aliases flagged, got ${JSON.stringify(byFile.get('apps/web/req-alias.js'))}`,
    );
    for (const f of [
      'apps/web/dyn-destructure.js',
      'apps/web/dyn-obj-destructure.js',
      'apps/web/dyn-member.js',
      'apps/web/dyn-default-param.js',
      'apps/web/dyn-nonliteral.js',
    ]) {
      assert.ok(
        (byFile.get(f) || []).length >= 1,
        `Expected ${f} to be flagged by browser audit, got 0 violations`,
      );
    }
    assert.equal(
      byFile.has('apps/web/legit-m17.ts'),
      false,
      `Expected legit-m17.ts to have 0 violations, got ${JSON.stringify(byFile.get('apps/web/legit-m17.ts'))}`,
    );
  });

  it('M-18: compileTsx compiles single-line JSX containing `=>` and `//` as JSX rather than a TS generic arrow function', () => {
    const jsxSrc = [
      'export function Demo() {',
      '  return <code>(x) => x // comment</code>;',
      '}',
    ].join('\n');
    const out = compileTsx(jsxSrc, 'demo.tsx');
    assert.match(out, /h\(\s*"code"/, `Expected JSX element "code", got:\n${out}`);
    assert.ok(out.includes('(x) => x // comment'), `Expected JSX text preserved, got:\n${out}`);

    // Genuine TS generic arrow function with trailing line comment must STILL strip cleanly
    const tsGeneric = [
      'export const id = <T>(x: T) => x // trailing comment',
      'export const after = 1;',
    ].join('\n');
    const tsOut = compileTsx(tsGeneric, 'generic.tsx');
    assert.ok(!tsOut.includes('h("T"'), `Must NOT treat TS generic <T>(x: T) => x // comment as JSX:\n${tsOut}`);
  });

  it('M-19: computeTaskHash for audit target invalidates when files inside symlinked/junctioned directories change', async () => {
    const ws = makeTempDir('m19-cache-');
    await initProject({ dir: ws, preset: 'empty', name: 'm19ws', scope: 'm19ws', silent: true });
    await generateProject({ generator: 'app', name: 'web', appType: 'frontend', dir: ws, silent: true });

    const sharedDir = path.join(ws, 'shared-linked');
    const fileInLinked = writeFile(sharedDir, 'mod.ts', 'export const a = 1;\n');
    fs.symlinkSync(sharedDir, path.join(ws, 'apps', 'web', 'linked-dir'), DIR_LINK_TYPE);
    // Cycle junction to verify walkAudit does not infinitely recurse
    fs.symlinkSync(path.join(ws, 'apps', 'web'), path.join(ws, 'apps', 'web', 'self-loop'), DIR_LINK_TYPE);

    const workspace = loadWorkspace(ws);
    const graph = buildProjectGraph(workspace);
    const hash1 = computeTaskHash(workspace, graph, { projectName: 'web', targetName: 'audit' });

    // Mutate file inside linked directory
    fs.writeFileSync(fileInLinked, 'export const a = 2; eval("evil");\n', 'utf8');
    const hash2 = computeTaskHash(workspace, graph, { projectName: 'web', targetName: 'audit' });
    assert.notEqual(hash1, hash2, 'Audit task hash MUST change when file behind directory symlink/junction is modified');
  });

  it('M-20: guard-zero-deps.mjs blocks env -S / --split-string and PowerShell /e, -Command:, -EncodedCommand: bypasses', async () => {
    const ws = makeTempDir('m20-guard-');
    await initProject({ dir: ws, preset: 'frontend', ai: false, silent: true });
    initConsumerAi({ dir: ws, agents: 'all', strictZeroDep: true, silent: true });

    const hookScript = path.join(ws, '.agents', 'hooks', 'guard-zero-deps.mjs');
    const runHook = (cmd) => {
      const res = spawnSync(process.execPath, [hookScript], {
        input: JSON.stringify({ toolCall: { name: 'run_command', args: { CommandLine: cmd } } }),
        encoding: 'utf8',
      });
      assert.equal(res.status, 0, `Hook crashed on "${cmd}": ${res.stderr}`);
      return JSON.parse(res.stdout.trim()).decision;
    };

    const encInstall = Buffer.from('npm install lodash', 'utf16le').toString('base64');
    const encSafe = Buffer.from('npm test', 'utf16le').toString('base64');

    const blocked = [
      'env -S "npm install lodash"',
      'env --split-string "pnpm add zod"',
      'env --split-string="yarn add react"',
      'env -S "npm --silent" install lodash',
      'env -iS "npm i evil"',
      'env -S"npm install evil"',
      `powershell /e ${encInstall}`,
      `powershell /ec ${encInstall}`,
      `powershell /EncodedCommand ${encInstall}`,
      `powershell -EncodedCommand:${encInstall}`,
      `powershell /e:${encInstall}`,
      'powershell -Command:"npm install lodash"',
      'pwsh -c:"pnpm add zod"',
      'powershell /Command:"yarn add foo"',
      'powershell /ExecutionPolicy:Bypass -Command:"npm install lodash"',
    ];
    for (const cmd of blocked) {
      assert.equal(runHook(cmd), 'deny', `Expected DENY for "${cmd}"`);
    }

    const allowed = [
      'env -S "npm test"',
      'env --split-string="npm run lint"',
      `powershell /e ${encSafe}`,
      `powershell -EncodedCommand:${encSafe}`,
      'powershell -Command:"npm test"',
      'powershell /File:scripts/build.ps1',
    ];
    for (const cmd of allowed) {
      assert.equal(runHook(cmd), 'allow', `Expected ALLOW for "${cmd}"`);
    }
  });

  it('M-21: wildcard --host 0.0.0.0 normalizes handle.url & proxy upstream to connectable 127.0.0.1 while keeping handle.host raw', async () => {
    const ws = makeTempDir('m21-host-');
    writeFile(ws, 'index.html', '<!doctype html><html><body><h1>OK</h1></body></html>\n');
    writeFile(
      ws,
      'api.mjs',
      [
        "import http from 'node:http';",
        'const host = process.env.HOST || "127.0.0.1";',
        'const port = Number(process.env.PORT || 0);',
        'const server = http.createServer((req, res) => {',
        '  res.writeHead(200, { "Content-Type": "application/json" });',
        '  res.end(JSON.stringify({ ok: true, url: req.url }));',
        '});',
        'server.listen(port, host);',
      ].join('\n') + '\n',
    );

    const be = await startBackendServer({
      entry: path.join(ws, 'api.mjs'),
      host: '0.0.0.0',
      port: 0,
      watch: false,
      silent: true,
      waitForReady: true,
    });
    let dev = null;
    try {
      assert.equal(be.host, '0.0.0.0', 'Backend handle.host must remain raw bind address');
      assert.match(be.url, /^http:\/\/127\.0\.0\.1:\d+$/, `Expected normalized backend url, got ${be.url}`);

      dev = await startDevServer({
        dir: ws,
        host: '0.0.0.0',
        port: 0,
        proxy: be.url,
        managedWatch: true,
        silent: true,
      });
      assert.equal(dev.host, '0.0.0.0', 'Dev handle.host must remain raw bind address');
      assert.match(dev.url, /^http:\/\/127\.0\.0\.1:\d+$/, `Expected normalized dev url, got ${dev.url}`);

      // Fetching dev.url directly MUST return 200 (not self-blocked 403!)
      const pageRes = await fetch(dev.url);
      assert.equal(pageRes.status, 200, `Expected 200 on ${dev.url}, got ${pageRes.status}`);

      // Proxying /api/ping MUST succeed against normalized backend upstream
      const apiRes = await fetch(`${dev.url}/api/ping`);
      assert.equal(apiRes.status, 200, `Expected 200 on ${dev.url}/api/ping, got ${apiRes.status}`);
      const json = await apiRes.json();
      assert.equal(json.ok, true);
    } finally {
      if (dev) await dev.close();
      await be.close();
    }
  });

  it('M-22: dbGenerate rejects --out and --snapshot overrides escaping containment root (including via symlinks)', async () => {
    const parent = makeTempDir('m22-db-');
    const ws = path.join(parent, 'ws');
    const outsideDir = path.join(parent, 'outside');
    fs.mkdirSync(outsideDir, { recursive: true });
    writeFile(ws, 'nulweld.json', { workspace: { appsDir: 'apps', libsDir: 'libs' }, imports: {} });

    const ormEntryUrl = new URL('../../packages/orm/index.js', import.meta.url).href;
    const cfgPath = writeFile(
      ws,
      'orm.config.mjs',
      `import { DataSource } from ${JSON.stringify(ormEntryUrl)};\nexport default {\n  dataSource: new DataSource({ type: 'sqlite', database: ':memory:' }),\n  entities: [],\n};\n`,
    );

    // Junction inside workspace pointing outside
    fs.symlinkSync(outsideDir, path.join(ws, 'linked-out'), DIR_LINK_TYPE);

    await assert.rejects(
      () => dbGenerate({ name: 'esc_out', config: cfgPath, out: '../outside', cwd: ws, workspaceRoot: ws, silent: true }),
      /out|escaping|workspace/i,
    );
    await assert.rejects(
      () => dbGenerate({ name: 'esc_snap', config: cfgPath, snapshot: '../outside/snap.json', cwd: ws, workspaceRoot: ws, silent: true }),
      /snapshot|escaping|workspace/i,
    );
    await assert.rejects(
      () => dbGenerate({ name: 'esc_link', config: cfgPath, out: 'linked-out/migs', cwd: ws, workspaceRoot: ws, silent: true }),
      /out|escaping|workspace/i,
    );
    // Standalone (without workspaceRoot) must still contain within configDir
    await assert.rejects(
      () => dbGenerate({ name: 'esc_no_ws', config: cfgPath, out: '../outside', cwd: ws, silent: true }),
      /out|escaping|workspace/i,
    );
  });

  it('M-23: packPackages tryRealPath canonicalizes non-existent --out paths beneath a symlinked/junctioned parent pointing to packages/', () => {
    const ws = makeTempDir('m23-pack-');
    writeFile(ws, 'packages/core/package.json', {
      name: '@nulweld/web',
      version: '0.1.0',
      type: 'module',
      main: './index.js',
      exports: { '.': './index.js' },
      dependencies: {},
      devDependencies: {},
      engines: { node: '>=24.0.0' },
    });
    writeFile(ws, 'packages/core/index.js', 'export const ok = true;\n');

    const linkToPackages = path.join(ws, 'link-to-packages');
    fs.symlinkSync(path.join(ws, 'packages'), linkToPackages, DIR_LINK_TYPE);

    // Non-existent subdirectory beneath the junction pointing to packages/
    const evilOut = path.join(linkToPackages, 'nonexistent-child', 'deep');
    assert.throws(
      () => packPackages({ rootDir: ws, outDir: evilOut, silent: true }),
      /Refusing to use output directory.*inside packages directory/i,
    );
    assert.equal(
      fs.existsSync(path.join(ws, 'packages', 'nonexistent-child')),
      false,
      'Must not create directories inside packages/ through symlinked parent',
    );
  });

  it('L-10: nulweld run forwards --minify / --no-minify / --ssr-entry overrides and nulweld:build-server forwards client ssrEntry', async () => {
    const ws = makeTempDir('l10-run-');
    await initProject({ dir: ws, preset: 'empty', name: 'l10ws', scope: 'l10ws', silent: true });
    await generateProject({ generator: 'app', name: 'web', appType: 'frontend', dir: ws, silent: true });
    await generateProject({ generator: 'app', name: 'api', appType: 'backend', dir: ws, silent: true });

    // Add comments in app.tsx so minify vs no-minify is clearly observable, plus a custom SSR entry
    writeFile(
      ws,
      'apps/web/main.ts',
      '/* L10_KEEP_COMMENT_MARKER */\nexport const greeting = "hello";\nconsole.log(greeting);\n',
    );
    writeFile(
      ws,
      'apps/web/index.html',
      '<!doctype html><html><head></head><body><div id="app"></div><script type="module" src="./main.ts"></script></body></html>\n',
    );
    writeFile(
      ws,
      'apps/web/custom-ssr.ts',
      'export function render() { return "<div>ssr-ok</div>"; }\n',
    );

    // Enable minify: true in apps/web/project.json so we can test `--no-minify` overriding it AND `--ssr-entry`
    const webProjPath = path.join(ws, 'apps', 'web', 'project.json');
    const webProj = JSON.parse(fs.readFileSync(webProjPath, 'utf8'));
    webProj.targets.build.options = { ...(webProj.targets.build.options || {}), minify: true };
    fs.writeFileSync(webProjPath, JSON.stringify(webProj, null, 2) + '\n', 'utf8');

    // 1. CLI `nulweld run web:build --no-minify --ssr-entry apps/web/custom-ssr.ts --skip-cache`
    const outNoMin = path.join(ws, 'dist-no-min');
    const runRes = spawnSync(
      process.execPath,
      [CLI_ENTRY, 'run', 'web:build', '--out', outNoMin, '--no-minify', '--ssr-entry', 'apps/web/custom-ssr.ts', '--skip-cache'],
      { cwd: ws, encoding: 'utf8' },
    );
    assert.equal(runRes.status, 0, `nulweld run failed: ${runRes.stdout}\n${runRes.stderr}`);
    const jsFiles = fs.readdirSync(outNoMin).filter((f) => f.startsWith('main.') && f.endsWith('.js'));
    assert.equal(jsFiles.length, 1);
    const builtJs = fs.readFileSync(path.join(outNoMin, jsFiles[0]), 'utf8');
    assert.ok(builtJs.includes('L10_KEEP_COMMENT_MARKER'), 'Expected --no-minify to preserve JS comment');
    assert.ok(
      fs.existsSync(path.join(outNoMin, '.ssr', 'ssr-manifest.json')),
      'Expected --ssr-entry forwarded via `nulweld run` to produce .ssr/ssr-manifest.json',
    );

    // 2. `nulweld:build-server` with `clientProject` forwards client's `ssrEntry`
    webProj.targets.build.options.ssrEntry = 'apps/web/custom-ssr.ts';
    fs.writeFileSync(webProjPath, JSON.stringify(webProj, null, 2) + '\n', 'utf8');
    const apiProjPath = path.join(ws, 'apps', 'api', 'project.json');
    const apiProj = JSON.parse(fs.readFileSync(apiProjPath, 'utf8'));
    apiProj.targets.build.options = { ...(apiProj.targets.build.options || {}), clientProject: 'web' };
    fs.writeFileSync(apiProjPath, JSON.stringify(apiProj, null, 2) + '\n', 'utf8');

    const workspace = loadWorkspace(ws);
    const fullOut = path.join(ws, 'dist-fullstack-l10');
    const fsRes = await runTarget({
      workspace,
      projectName: 'api',
      targetName: 'build',
      cliOptions: { out: fullOut },
      skipCache: true,
      silent: true,
    });
    assert.equal(fsRes.ok, true);
    assert.ok(
      fs.existsSync(path.join(fullOut, 'server', 'ssr-manifest.json')),
      'Expected full-stack build to emit server/ssr-manifest.json',
    );
    const clientFiles = fs.readdirSync(path.join(fullOut, 'client'));
    assert.ok(
      !clientFiles.some((f) => f.startsWith('custom-ssr')),
      `Expected forwarded client ssrEntry to be excluded from public client/, got: ${JSON.stringify(clientFiles)}`,
    );
  });

  it('L-11: dev server treats Accept header case-insensitively and builder CSS URL rewriting ignores comments and property strings', async () => {
    const ws = makeTempDir('l11-case-css-');
    writeFile(ws, 'index.html', '<!doctype html><html><head><link rel="stylesheet" href="./app.css"></head><body><h1>SPA_INDEX</h1></body></html>\n');
    writeFile(ws, 'about.ts', 'export const page = "ABOUT_MODULE";\n');
    writeFile(ws, 'base.css', '.base { color: green; }\n');
    writeFile(ws, 'logo.svg', '<svg xmlns="http://www.w3.org/2000/svg"></svg>\n');
    writeFile(
      ws,
      'app.css',
      [
        '@import "./base.css";',
        '/* comment with url(./base.css) and @import "./base.css" */',
        '.str::before { content: "url(./base.css) @import \'./base.css\'"; }',
        '.str2::before { content: "/*"; }',
        '.real { background: url("./base.css"); }',
        '.str3::after { content: "*/"; }',
      ].join('\n') + '\n',
    );

    // 1. Dev server case-insensitive `Accept: TEXT/HTML` falls back to index.html rather than serving `about.ts`
    const dev = await startDevServer({ dir: ws, port: 0, managedWatch: true, silent: true });
    try {
      const res = await fetch(`${dev.url}/about`, { headers: { Accept: 'TEXT/HTML,application/xhtml+xml' } });
      assert.equal(res.status, 200);
      const body = await res.text();
      assert.ok(body.includes('SPA_INDEX'), `Expected SPA index.html for Accept: TEXT/HTML, got:\n${body}`);
    } finally {
      await dev.close();
    }

    // 2. Builder CSS URL rewriting preserves comments and property strings while rewriting real @import and url()
    const outDir = path.join(ws, 'dist-l11');
    const built = await buildProject({ dir: ws, out: outDir, minify: false, workspaceRoot: ws, silent: true });
    const hashedCssRel = built.manifest['/app.css'];
    assert.ok(hashedCssRel, 'Expected hashed /app.css');
    const cssOut = fs.readFileSync(path.join(outDir, hashedCssRel.replace(/^\/+/, '')), 'utf8');
    const hashedBase = path.posix.basename(built.manifest['/base.css']);

    assert.ok(cssOut.includes(`@import "./${hashedBase}";`), `Expected real @import rewritten to ${hashedBase}, got:\n${cssOut}`);
    assert.ok(cssOut.includes(`url("./${hashedBase}")`), `Expected real url() rewritten to ${hashedBase}, got:\n${cssOut}`);
    assert.ok(
      cssOut.includes('/* comment with url(./base.css) and @import "./base.css" */'),
      `Expected CSS comment untouched, got:\n${cssOut}`,
    );
    assert.ok(
      cssOut.includes(`content: "url(./base.css) @import './base.css'"`),
      `Expected CSS property string untouched, got:\n${cssOut}`,
    );
  });

  it('L-12: Azure pipeline uses portable mktemp trailing XXXXXX and serve-demo.mjs recognizes NODE_ENV=prod', async () => {
    // 1. Portable mktemp template in .azure-pipelines/nulweld-deploy.yml
    const yml = fs.readFileSync(path.join(REPO_ROOT, '.azure-pipelines', 'nulweld-deploy.yml'), 'utf8');
    assert.ok(
      yml.includes('nulweld-publish.npmrc.XXXXXX'),
      'Expected portable trailing .XXXXXX template in nulweld-deploy.yml',
    );
    assert.ok(
      !yml.includes('nulweld-publish.XXXXXX.npmrc'),
      'Non-portable middle XXXXXX template must be removed from nulweld-deploy.yml',
    );

    // 2. serve-demo.mjs treats NODE_ENV=prod (and trimmed uppercase PROD) identically to production (enables HSTS)
    const distDir = makeTempDir('l12-demo-');
    writeFile(distDir, 'index.html', '<!doctype html><html><head></head><body><h1>Demo</h1></body></html>\n');

    const prevNodeEnv = process.env.NODE_ENV;
    const prevDisableHsts = process.env.DISABLE_HSTS;
    let app = null;
    try {
      process.env.NODE_ENV = ' prod ';
      delete process.env.DISABLE_HSTS;
      const created = await createDemoServer({
        distDir,
        accessLog: false,
        shutdownHooks: false,
        logger: { level: 'silent' },
      });
      app = created.app;
      const info = await app.listen({ port: 0, host: '127.0.0.1' });
      const res = await fetch(`http://127.0.0.1:${info.port}/`);
      assert.equal(res.status, 200);
      assert.ok(
        res.headers.get('strict-transport-security'),
        'Expected HSTS enabled when NODE_ENV=prod',
      );
    } finally {
      if (app) await app.close();
      if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = prevNodeEnv;
      if (prevDisableHsts === undefined) delete process.env.DISABLE_HSTS;
      else process.env.DISABLE_HSTS = prevDisableHsts;
    }
  });
});

describe('CLI & Packaging Security & Compiler Regressions (M-11..M-16, L-9..L-10)', () => {
  it('M-11: auditProject blocks data:/javascript:/vbscript:/file:/blob: URLs and HTML importmap scope keys while preserving safe icon & CSS data URIs', async () => {
    const ws = makeTempDir('m11-audit-schemes-');
    await initProject({ dir: ws, preset: 'empty', name: 'm11ws', scope: 'm11ws', silent: true });
    await generateProject({ generator: 'app', name: 'web', appType: 'frontend', dir: ws, silent: true });

    // 1. Safe baseline (including legitimate SVG/PNG icon data:image/* links & CSS data:image/font URLs) passes audit
    writeFile(
      ws,
      'apps/web/index.html',
      [
        '<!doctype html>',
        '<html><head>',
        '<link rel="icon" type="image/svg+xml" href="data:image/svg+xml,%3Csvg xmlns=\'http://www.w3.org/2000/svg\'/%3E">',
        '<link rel="shortcut icon" href="data:image/png;base64,iVBORw0KGgo=">',
        '<link rel="apple-touch-icon" href="data:image/png;base64,iVBORw0KGgo=">',
        '<link rel="mask-icon" href="data:image/svg+xml;charset=utf-8,%3Csvg/%3E">',
        '<link rel="canonical" href="https://nulweld.dev/">',
        '<script type="importmap">{"imports":{"@nulweld/web":"/packages/core/index.js"},"scopes":{"/app/":{"local":"/local.js"}}}</script>',
        '</head><body><script type="module" src="./main.js"></script></body></html>',
      ].join('\n') + '\n',
    );
    writeFile(ws, 'apps/web/main.js', 'export const ok = true;\n');
    writeFile(
      ws,
      'apps/web/safe.css',
      [
        '.bg { background-image: url("data:image/svg+xml,%3Csvg xmlns=\'http://www.w3.org/2000/svg\'/%3E"); }',
        '@font-face { font-family: "Test"; src: url("data:font/woff2;base64,AAAA"); }',
      ].join('\n') + '\n',
    );
    const cleanAudit = auditProject({ dir: ws, silent: true });
    assert.equal(cleanAudit.ok, true, `Expected safe icon & CSS data URIs to pass audit, got: ${JSON.stringify(cleanAudit.violations)}`);

    // 2. Inject forbidden schemes in nulweld.json (imports & scopes, keys & values)
    const rootCfgPath = path.join(ws, 'nulweld.json');
    const rootCfg = JSON.parse(fs.readFileSync(rootCfgPath, 'utf8'));
    rootCfg.imports = {
      ...(rootCfg.imports || {}),
      'evil-data': 'data:text/javascript,export default 1',
      'evil-js': 'javascript:alert(1)',
      'evil-vbs': 'vbscript:msgbox(1)',
      'evil-file': 'file:///etc/passwd',
      'evil-blob': 'blob:https://example.com/123',
      'https://cdn.evil.example/key.js': '/local.js',
    };
    rootCfg.scopes = {
      'data:text/plain,scope': { ok: '/local.js' },
      'file:///etc/': { 'scoped-blob': 'blob:https://example.com/456' },
      '/app/': { 'javascript:key': 'vbscript:val' },
    };
    fs.writeFileSync(rootCfgPath, JSON.stringify(rootCfg, null, 2) + '\n', 'utf8');

    // Rejected `evil-data` must NOT be whitelisted into importsMap when imported in JS
    writeFile(ws, 'apps/web/main.js', "import x from 'evil-data';\nconsole.log(x);\n");

    // 3. Inject forbidden schemes in HTML importmap (including scopes keys!), <script src>, and <link href>
    writeFile(
      ws,
      'apps/web/bad.html',
      [
        '<!doctype html><html><head>',
        '<script type="importmap">',
        JSON.stringify({
          imports: {
            'html-data': 'data:text/javascript,alert(1)',
            'html-js': 'javascript:alert(1)',
            'html-file': 'file:///tmp/x.js',
            'html-blob': 'blob:https://example.com/abc',
          },
          scopes: {
            'https://evil.cdn.example/': { local: '/local.js' },
            'data:text/javascript,scope': { x: 'vbscript:1' },
          },
        }),
        '</script>',
        '<script src="data:text/javascript,alert(1)"></script>',
        '<script src="javascript:alert(1)"></script>',
        '<script src="file:///tmp/evil.js"></script>',
        '<script src="blob:https://example.com/s"></script>',
        '<link rel="icon" href="data:text/html,<script>alert(1)</script>">',
        '<link rel="icon" href="https://evil.cdn.example/fav.ico">',
        '<link rel="icon" href="javascript:alert(1)">',
        '<link rel="stylesheet" href="data:text/css,body{color:red}">',
        '<link rel="stylesheet" href="data:image/svg+xml,%3Csvg/%3E">',
        '<link rel="icon stylesheet" href="data:image/svg+xml,%3Csvg/%3E">',
        '<link rel="modulepreload" href="data:text/javascript,1">',
        '<link rel="canonical" href="javascript:alert(1)">',
        '</head><body></body></html>',
      ].join('\n') + '\n',
    );

    // 4. Inject forbidden schemes in CSS @import and url(...)
    writeFile(
      ws,
      'apps/web/bad.css',
      [
        '@import "data:text/css,body{}";',
        '@import url(data:image/png;base64,AAAA);',
        '@import "file:///etc/passwd";',
        '.a { background: url("data:text/html,<script>alert(1)</script>"); }',
        '.b { background: url("javascript:alert(1)"); }',
        '.c { background: url("vbscript:msgbox(1)"); }',
        '.d { background: url("file:///etc/passwd"); }',
        '.e { background: url("blob:https://example.com/1"); }',
      ].join('\n') + '\n',
    );

    const badAudit = auditProject({ dir: ws, silent: true });
    assert.equal(badAudit.ok, false);
    const v = badAudit.violations;

    // Verify nulweld.json violations + refused whitelisting
    for (const expectedSpec of [
      'data:text/javascript,export default 1',
      'javascript:alert(1)',
      'vbscript:msgbox(1)',
      'file:///etc/passwd',
      'blob:https://example.com/123',
      'https://cdn.evil.example/key.js',
      'data:text/plain,scope',
      'file:///etc/',
      'blob:https://example.com/456',
      'javascript:key',
      'vbscript:val',
    ]) {
      assert.ok(
        v.some((x) => x.file === 'nulweld.json' && x.type === 'external_importmap_url' && x.specifier === expectedSpec),
        `Expected nulweld.json external_importmap_url for "${expectedSpec}", got: ${JSON.stringify(v.filter((x) => x.file === 'nulweld.json'))}`,
      );
    }
    assert.ok(
      v.some((x) => x.file.endsWith('main.js') && x.type === 'unmapped_import' && x.specifier === 'evil-data'),
      'Rejected nulweld.json data: import entry must NOT be whitelisted into importsMap',
    );

    // Verify HTML importmap (including scope keys!), <script src>, and <link href>
    for (const expectedSpec of [
      'data:text/javascript,alert(1)',
      'javascript:alert(1)',
      'file:///tmp/x.js',
      'blob:https://example.com/abc',
      'https://evil.cdn.example/',
      'data:text/javascript,scope',
      'vbscript:1',
    ]) {
      assert.ok(
        v.some((x) => x.file.endsWith('bad.html') && x.type === 'external_importmap_url' && x.specifier === expectedSpec),
        `Expected bad.html external_importmap_url for "${expectedSpec}"`,
      );
    }
    for (const expectedSpec of [
      'data:text/javascript,alert(1)',
      'javascript:alert(1)',
      'file:///tmp/evil.js',
      'blob:https://example.com/s',
      'data:text/html,<script>alert(1)</script>',
      'https://evil.cdn.example/fav.ico',
      'data:text/css,body{color:red}',
      'data:image/svg+xml,%3Csvg/%3E',
      'data:text/javascript,1',
    ]) {
      assert.ok(
        v.some((x) => x.file.endsWith('bad.html') && x.type === 'external_cdn_asset' && x.specifier === expectedSpec),
        `Expected bad.html external_cdn_asset for "${expectedSpec}"`,
      );
    }

    // Verify CSS @import and url(...)
    for (const expectedSpec of [
      'data:text/css,body{}',
      'data:image/png;base64,AAAA',
      'file:///etc/passwd',
      'data:text/html,<script>alert(1)</script>',
      'javascript:alert(1)',
      'vbscript:msgbox(1)',
      'blob:https://example.com/1',
    ]) {
      assert.ok(
        v.some((x) => x.file.endsWith('bad.css') && x.type === 'external_cdn_asset' && x.specifier === expectedSpec),
        `Expected bad.css external_cdn_asset for "${expectedSpec}"`,
      );
    }
  });

  it('M-12: buildProject rejects external CDN / data: / scheme URLs in existing HTML importmaps & scopes (without swallowing errors) and transformDevHtml filters them', async () => {
    const cases = [
      {
        label: 'imports https CDN',
        map: { imports: { evil: 'https://cdn.evil.example/lib.js' } },
      },
      {
        label: 'imports data: URI',
        map: { imports: { evil: 'data:text/javascript,export default 1' } },
      },
      {
        label: 'imports javascript: URI',
        map: { imports: { evil: 'javascript:alert(1)' } },
      },
      {
        label: 'scopes external key',
        map: { imports: {}, scopes: { 'https://cdn.evil.example/': { local: '/main.js' } } },
      },
      {
        label: 'scopes data: target',
        map: { imports: {}, scopes: { '/app/': { evil: 'data:text/javascript,1' } } },
      },
    ];

    for (const c of cases) {
      const appDir = makeTempDir('m12-build-');
      writeFile(appDir, 'main.js', 'export const x = 1;\n');
      writeFile(
        appDir,
        'index.html',
        `<!doctype html><html><head><script type="importmap">${JSON.stringify(c.map)}</script></head><body><script type="module" src="./main.js"></script></body></html>\n`,
      );
      const outDir = path.join(appDir, 'dist');
      await assert.rejects(
        () => buildProject({ dir: appDir, out: outDir, workspaceRoot: appDir, silent: true }),
        /External import map URL .* is not allowed in production build/i,
        `Expected buildProject to throw for ${c.label}`,
      );
    }

    // Secondary `<script type="importmap">` with external URL must also fail build
    const secondMapDir = makeTempDir('m12-second-map-');
    writeFile(secondMapDir, 'main.js', 'export const x = 1;\n');
    writeFile(
      secondMapDir,
      'index.html',
      [
        '<!doctype html><html><head>',
        '<script type="importmap">{"imports":{"local":"./main.js"}}</script>',
        '<script type="importmap">{"imports":{"evil":"data:text/javascript,alert(1)"}}</script>',
        '</head><body><script type="module" src="./main.js"></script></body></html>',
      ].join('\n') + '\n',
    );
    await assert.rejects(
      () => buildProject({ dir: secondMapDir, out: path.join(secondMapDir, 'dist'), workspaceRoot: secondMapDir, silent: true }),
      /External import map URL .* is not allowed in production build/i,
    );

    // Valid local importmap + malformed JSON importmap still build cleanly
    const validDir = makeTempDir('m12-valid-');
    writeFile(validDir, 'main.js', 'export const x = 1;\n');
    writeFile(
      validDir,
      'index.html',
      '<!doctype html><html><head><script type="importmap" nonce="n-ok">{"imports":{"local":"./main.js"},"scopes":{"/app/":{"local":"./main.js"}}}</script></head><body><script type="module" src="./main.js"></script></body></html>\n',
    );
    const builtValid = await buildProject({ dir: validDir, out: path.join(validDir, 'dist'), workspaceRoot: validDir, silent: true });
    const builtHtml = fs.readFileSync(path.join(validDir, 'dist', 'index.html'), 'utf8');
    assert.ok(builtHtml.includes('nonce="n-ok"'));
    assert.ok(builtHtml.includes(builtValid.manifest['/main.js']));

    // transformDevHtml filters external CDN & data: URLs from existing HTML importmap imports & scopes
    const devInput = [
      '<!doctype html><html><head>',
      '<script type="importmap" nonce="dev-n">',
      JSON.stringify({
        imports: {
          keep: '/keep.js',
          evilCdn: 'https://cdn.evil.example/a.js',
          evilData: 'data:text/javascript,1',
        },
        scopes: {
          'https://cdn.evil.example/': { a: '/a.js' },
          '/app/': { safe: '/s.js', bad: 'javascript:alert(1)' },
        },
      }),
      '</script></head><body></body></html>',
    ].join('\n');
    const devOut = transformDevHtml(devInput, { '@nulweld/web': '/packages/core/index.js' });
    assert.ok(devOut.includes('nonce="dev-n"'));
    assert.ok(devOut.includes('"/keep.js"'));
    assert.ok(devOut.includes('"@nulweld/web": "/packages/core/index.js"'));
    assert.equal(devOut.includes('cdn.evil.example'), false);
    assert.equal(devOut.includes('data:text/javascript'), false);
    assert.equal(devOut.includes('javascript:alert'), false);
  });

  it('M-13: extractRequireSpecifiers catches ES2022 string imports, string/computed destructuring, bracket & hex/octal/line-continuation escapes, paren/comma/optional callees, and reverse-order multi-hop aliases across audit & boundaries', async () => {
    const cases = [
      // 1. ES2022 string named imports (plain + hex escape)
      ['import { "createRequire" as cr } from "node:module"; cr(import.meta.url)("pkg-es2022");', ['pkg-es2022']],
      ['import { "\\x63reateRequire" as cr } from "node:module"; cr(import.meta.url)("pkg-es2022-hex");', ['pkg-es2022-hex']],
      // 2. String-keyed & computed destructuring
      ['const { "createRequire": cr } = mod; const r = cr(import.meta.url); r("pkg-destr-str");', ['pkg-destr-str']],
      ['const { "\\x63reateRequire": cr } = mod; cr(import.meta.url)("pkg-destr-hex");', ['pkg-destr-hex']],
      ['const { ["createRequire"]: cr } = mod; cr(import.meta.url)("pkg-destr-comp");', ['pkg-destr-comp']],
      // 3. Bracket access + hex/octal/line-continuation escapes (NO literal "require" / "createRequire" / "\\u")
      ['mod["\\x63reateRequire"](import.meta.url)("pkg-hex");', ['pkg-hex']],
      ['mod["\\143reateRequire"](import.meta.url)("pkg-oct");', ['pkg-oct']],
      ['mod["create\\\nRequire"](import.meta.url)("pkg-linecont");', ['pkg-linecont']],
      ['globalThis["\\x72equire"]("pkg-global-hex");', ['pkg-global-hex']],
      // 4. Parenthesized / comma / optional-chain callees
      ['(0, createRequire)(import.meta.url)("pkg-comma-cr");', ['pkg-comma-cr']],
      ['(createRequire)(import.meta.url)("pkg-paren-cr");', ['pkg-paren-cr']],
      ['createRequire?.(import.meta.url)?.("pkg-opt-cr");', ['pkg-opt-cr']],
      ['(0, (0, createRequire)(import.meta.url))("pkg-nested-comma");', ['pkg-nested-comma']],
      [
        'const r = (0, mod?.["\\x63reateRequire"])?.(import.meta.url); (0, r)("pkg-comma-r"); (r)("pkg-paren-r"); r?.("pkg-opt-r");',
        ['pkg-comma-r', 'pkg-paren-r', 'pkg-opt-r'],
      ],
      // 5. Reverse-order multi-hop aliases
      [
        [
          'function load() { return (0, r2)("pkg-rev-hop"); }',
          'const r2 = r1;',
          'const r1 = req;',
          'const req = cr2(import.meta.url);',
          'const cr2 = cr1;',
          'const cr1 = mod["\\x63reateRequire"];',
        ].join('\n'),
        ['pkg-rev-hop'],
      ],
    ];

    for (const [src, expected] of cases) {
      assert.deepEqual(
        extractRequireSpecifiers(src).map((s) => s.specifier),
        expected,
        `extractRequireSpecifiers failed for:\n${src}`,
      );
      const allReqs = extractAllModuleSpecifiers(src)
        .filter((s) => s.kind === 'require')
        .map((s) => s.specifier);
      assert.deepEqual(allReqs, expected, `extractAllModuleSpecifiers failed for:\n${src}`);
    }

    // Negative check: array literals & unrelated member calls produce zero false positives
    assert.deepEqual(
      extractRequireSpecifiers('const arr = ["createRequire"]; const r = require; router.r("/users");').map((s) => s.specifier),
      [],
    );

    // 6. End-to-end auditProject & checkWorkspaceBoundaries enforcement
    const ws = makeTempDir('m13-ws-');
    await initProject({ dir: ws, preset: 'empty', name: 'm13ws', scope: 'm13ws', silent: true });
    await generateProject({ generator: 'app', name: 'api', appType: 'backend', dir: ws, silent: true });
    await generateProject({ generator: 'app', name: 'other', appType: 'backend', dir: ws, silent: true });

    // Backend file hides external dep AND app->app boundary violation behind hex-escaped bracket + comma callee
    writeFile(
      ws,
      'apps/api/stealth.ts',
      [
        'import * as m from "node:module";',
        'function run() { return [(0, r2)("stealth-evil-pkg"), (0, r2)("../other/src/main.ts")]; }',
        'const r2 = r1;',
        'const r1 = (0, cr)(import.meta.url);',
        'const cr = m["\\x63reateRequire"];',
        'export { run };',
      ].join('\n') + '\n',
    );

    const audit = auditProject({ dir: ws, silent: true });
    assert.equal(audit.ok, false);
    assert.ok(
      audit.violations.some((v) => v.file.endsWith('stealth.ts') && v.type === 'unmapped_import' && v.specifier === 'stealth-evil-pkg'),
      `Expected auditProject to catch stealth-evil-pkg, got: ${JSON.stringify(audit.violations)}`,
    );

    const loadedWs = loadWorkspace(ws);
    const graph = buildProjectGraph(loadedWs);
    const boundary = checkWorkspaceBoundaries(loadedWs, graph);
    assert.equal(boundary.ok, false);
    assert.ok(
      boundary.violations.some((v) => v.file.endsWith('stealth.ts') && /cannot import from application "other"/i.test(v.message)),
      `Expected checkWorkspaceBoundaries to catch app->app stealth require, got: ${JSON.stringify(boundary.violations)}`,
    );
  });

  it('M-14: TsxTransformer & hasCodeDecorator treat / after function/class expressions as division (while keeping declarations as regex)', () => {
    // 1. Function & class expressions followed by division `/` (must NOT throw unterminated regex or swallow JSX)
    const fnDivJsx = compileTsx(
      'const a = function() {} / 2; const ui = <div className="ok">hi</div>; const b = 1 / 2; export { a, ui, b };',
      'fn-div.tsx',
    );
    assert.ok(fnDivJsx.includes('h("div"'), `Expected JSX after function expr division to compile, got:\n${fnDivJsx}`);

    const classDivJsx = compileTsx(
      'const C = class extends Base {} / 2; const ui = <span>{function() {} / 2}</span>; const s = `${class {} / 2}`; export { C, ui, s };',
      'cls-div.tsx',
    );
    assert.ok(classDivJsx.includes('h("span"'), `Expected JSX after class expr division to compile, got:\n${classDivJsx}`);

    const asyncTsReturnType = compileTsx(
      'const f = async function foo(a = () => {}): { x: number } { return { x: 1 }; } / 2; export { f };',
      'async-div.tsx',
    );
    assert.ok(asyncTsReturnType.includes('/ 2'), `Expected async function expr with TS return type to compile cleanly:\n${asyncTsReturnType}`);

    // 2. Function & class DECLARATIONS followed by regex literal containing JSX-like `<div/>` must still parse as regex
    const declRegex = compileTsx(
      'function decl() {}\n/<div\\/>/.test("x");\nclass Decl {}\n/<span\\/>/.test("y");\nexport { decl, Decl };',
      'decl-re.tsx',
    );
    assert.ok(declRegex.includes('/<div\\/>/'), `Declaration followed by regex must remain regex:\n${declRegex}`);
    assert.ok(declRegex.includes('/<span\\/>/'), `Class declaration followed by regex must remain regex:\n${declRegex}`);
    assert.equal(declRegex.includes('h("div"'), false);

    // 3. hasCodeDecorator must detect @Decorator on the same line after `function() {} / 2` or `class {} / 2`
    const fnExprDec = compileTsx(
      'import { Component } from "@nulweld/web"; const x = function() {} / 2; @Component({ tag: "x-fn" }) export class FnApp { n = 1 / 2; }',
      'fn-dec.tsx',
    );
    assert.equal(fnExprDec.includes('@Component'), false, `Decorator after function() {} / 2 must be lowered:\n${fnExprDec}`);
    assert.ok(fnExprDec.includes('__applyClassDecorators'), `Expected __applyClassDecorators helper output:\n${fnExprDec}`);

    const clsExprDec = compileTsx(
      'import { Component } from "@nulweld/web"; const C = class {} / 2; @Component({ tag: "x-cls" }) export class ClsApp { n = 1 / 2; }',
      'cls-dec.tsx',
    );
    assert.equal(clsExprDec.includes('@Component'), false, `Decorator after class {} / 2 must be lowered:\n${clsExprDec}`);
    assert.ok(clsExprDec.includes('__applyClassDecorators'), `Expected __applyClassDecorators helper output:\n${clsExprDec}`);

    // Real regex after declaration containing `@` must NOT trigger decorator lowering
    const declAtRegex = compileTsx(
      'function f() {} /@notADecorator/.test("x"); export { f };',
      'decl-at-re.tsx',
    );
    assert.ok(declAtRegex.includes('/@notADecorator/'));
    assert.equal(declAtRegex.includes('__applyClassDecorators'), false);
  });

  it('M-15: scss-compiler evaluates @if boolean ops adjacent to parens, handles #{...} comparison/boolean ops without crashing, and rejects malformed @include calls', () => {
    // 1. `@if` boolean operators adjacent to parens
    const parenOpsCss = compileScss(
      [
        '@if (true) and(false) { .bad1 { color: red; } } @else { .ok1 { color: green; } }',
        '@if (true)and(false) { .bad2 { color: red; } } @else { .ok2 { color: green; } }',
        '@if (false) or(true) { .ok3 { color: blue; } }',
        '@if (false)or(true) { .ok4 { color: purple; } }',
        '@if (true)and false { .bad5 { color: red; } } @else { .ok5 { color: teal; } }',
        '@if color(srgb 1 0 0) { .ok6 { color: black; } }',
      ].join('\n'),
      'paren-ops.scss',
    ).css;
    assert.equal(parenOpsCss.includes('.bad1'), false, parenOpsCss);
    assert.equal(parenOpsCss.includes('.bad2'), false, parenOpsCss);
    assert.equal(parenOpsCss.includes('.bad5'), false, parenOpsCss);
    assert.ok(parenOpsCss.includes('.ok1'), parenOpsCss);
    assert.ok(parenOpsCss.includes('.ok2'), parenOpsCss);
    assert.ok(parenOpsCss.includes('.ok3'), parenOpsCss);
    assert.ok(parenOpsCss.includes('.ok4'), parenOpsCss);
    assert.ok(parenOpsCss.includes('.ok5'), parenOpsCss);
    assert.ok(parenOpsCss.includes('.ok6'), parenOpsCss);

    // 2. `#{...}` containing comparison or boolean ops must NOT split inside interpolation or crash
    const interpCss = compileScss(
      [
        '@if #{1 < 2} { .ok-lt { display: block; } }',
        '@if #{a == b} == "a == b" { .ok-eq { display: flex; } }',
        '@if #{true and false} { .ok-and { display: grid; } }',
      ].join('\n'),
      'interp-ops.scss',
    ).css;
    assert.ok(interpCss.includes('.ok-lt'), interpCss);
    assert.ok(interpCss.includes('.ok-and'), interpCss);

    // 3. `@include` quote-aware balanced-paren scanner & trailing-token rejection
    const validIncludeCss = compileScss(
      '@mixin box($label) { .box { content: $label; } }\n@include box("a)");\n',
      'inc-ok.scss',
    ).css;
    assert.ok(validIncludeCss.includes('content: "a)"'), validIncludeCss);

    assert.throws(
      () => compileScss('@mixin box($x) { .b { content: $x; } }\n@include box("a)"\n;', 'inc-unclosed-str.scss'),
      /SyntaxError|Unclosed '\('/i,
    );
    assert.throws(
      () => compileScss('@mixin box($x) { .b { width: $x; } }\n@include box(calc(10px + 2px);', 'inc-unclosed-nested.scss'),
      /SyntaxError|Unclosed '\('/i,
    );
    assert.throws(
      () => compileScss('@mixin box($x) { .b { width: $x; } }\n@include box(10px) extra;', 'inc-trailing.scss'),
      /Unexpected trailing syntax/i,
    );
    assert.throws(
      () => compileScss('@mixin box($x) { .b { width: $x; } }\n@include box(10px) (20px);', 'inc-double-paren.scss'),
      /Unexpected trailing syntax/i,
    );
  });

  it('L-10: packPackages realpath assertSafeOutDir guard rejects --out symlinked/junctioned to process.cwd()', () => {
    const ws = makeTempDir('l10-pack-cwd-');
    writeFile(ws, 'packages/core/package.json', {
      name: '@nulweld/web',
      version: '0.1.0',
      type: 'module',
      main: './index.js',
      exports: { '.': './index.js' },
      dependencies: {},
      devDependencies: {},
      engines: { node: '>=24.0.0' },
    });
    writeFile(ws, 'packages/core/index.js', 'export const ok = true;\n');

    const actualCwd = path.join(ws, 'actual-cwd');
    fs.mkdirSync(actualCwd, { recursive: true });
    const sentinel = path.join(actualCwd, 'keep-me.txt');
    fs.writeFileSync(sentinel, 'do-not-delete\n', 'utf8');

    const linkToCwd = path.join(ws, 'link-to-cwd');
    fs.symlinkSync(actualCwd, linkToCwd, DIR_LINK_TYPE);

    const prevCwd = process.cwd();
    process.chdir(actualCwd);
    try {
      assert.throws(
        () => packPackages({ rootDir: ws, outDir: linkToCwd, silent: true }),
        /Refusing to clear output directory.*overlaps or contains/i,
      );
      assert.equal(
        fs.existsSync(sentinel),
        true,
        'Sentinel file inside process.cwd() must NOT be deleted when --out is a symlink to cwd',
      );
    } finally {
      process.chdir(prevCwd);
    }
  });
});
