import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { extractImportSpecifiers } from '../../packages/cli/lib/lexer.mjs';
import { auditProject } from '../../packages/cli/lib/audit.mjs';
import { checkWorkspaceBoundaries } from '../../packages/cli/lib/boundaries.mjs';
import { buildProjectGraph } from '../../packages/cli/lib/graph.mjs';
import { buildProject } from '../../packages/cli/lib/builder.mjs';
import {
  computeTaskHash,
  readCacheEntry,
  restoreCacheOutputs,
  writeCacheEntry,
} from '../../packages/cli/lib/cache.mjs';
import { loadWorkspace } from '../../packages/cli/lib/workspace.mjs';
import { compileTsx, transformJsx } from '../../packages/cli/tsx-compiler.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '../..');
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

describe('CLI Review Round 2 Fixes (H-7, M-15..M-19, L-6, L-7)', () => {
  it('H-7: inline `import { type X }` / `export { type X }` are treated as runtime imports and caught by audit & boundaries for backend packages', () => {
    // Lexer contract: declaration-level `import type` / `export type` -> typeOnly: true;
    // inline `import { type X }` / `export { type X }` -> typeOnly: false.
    const inlineImp = extractImportSpecifiers('import { type Request } from "@nulweld/server";');
    assert.equal(inlineImp.length, 1);
    assert.equal(inlineImp[0].typeOnly, false);

    const inlineExp = extractImportSpecifiers('export { type Entity } from "@nulweld/orm";');
    assert.equal(inlineExp.length, 1);
    assert.equal(inlineExp[0].typeOnly, false);

    const declImp = extractImportSpecifiers('import type { Request } from "@nulweld/server";');
    assert.equal(declImp.length, 1);
    assert.equal(declImp[0].typeOnly, true);

    const declExp = extractImportSpecifiers('export type { Entity } from "@nulweld/orm";');
    assert.equal(declExp.length, 1);
    assert.equal(declExp[0].typeOnly, true);

    // End-to-end audit + boundary verification on browser app importing @nulweld/server or runtime:node workspace lib
    const ws = makeTempDir('h7-inline-type-');
    writeFile(ws, 'nulweld.json', {
      workspace: { scope: 'acme', boundaries: { enforce: true } },
      imports: {},
    });
    writeFile(ws, 'libs/backend-sdk/project.json', {
      name: 'backend-sdk',
      projectType: 'library',
      runtime: 'node',
      importPath: '@acme/backend-sdk',
      tags: ['type:lib', 'runtime:node'],
    });
    writeFile(ws, 'libs/backend-sdk/index.ts', 'export interface SecretCfg { token: string }\n');
    writeFile(ws, 'apps/web/project.json', {
      name: 'web',
      projectType: 'application',
      runtime: 'browser',
      tags: ['type:app', 'runtime:browser'],
    });
    writeFile(
      ws,
      'apps/web/main.ts',
      'import { type SecretCfg } from "@acme/backend-sdk";\nexport const cfg: SecretCfg = { token: "x" };\n',
    );

    const loaded = loadWorkspace(ws, { rootDir: ws });
    const boundariesBad = checkWorkspaceBoundaries(loaded);
    assert.equal(boundariesBad.ok, false);
    assert.ok(boundariesBad.violations.some((v) => v.type === 'boundary_runtime_mismatch'));

    const auditBad = auditProject({ dir: ws, projectName: 'web', silent: true });
    assert.equal(auditBad.ok, false);
    assert.ok(
      auditBad.violations.some(
        (v) => v.type === 'unmapped_import' || v.type === 'boundary_runtime_mismatch',
      ),
    );

    // Switching to declaration-level `import type` passes both audit and boundaries cleanly
    writeFile(
      ws,
      'apps/web/main.ts',
      'import type { SecretCfg } from "@acme/backend-sdk";\nexport const cfg: SecretCfg = { token: "x" };\n',
    );
    const boundariesGood = checkWorkspaceBoundaries(loaded);
    assert.equal(boundariesGood.ok, true, JSON.stringify(boundariesGood.violations));
    const auditGood = auditProject({ dir: ws, projectName: 'web', silent: true });
    assert.equal(auditGood.ok, true, JSON.stringify(auditGood.violations));
  });

  it('M-15: cache.mjs retries transient EPERM/EACCES/EBUSY on fs.renameSync (write & restore) and fs.readFileSync (fingerprint), while handling collisions', () => {
    const wsDir = makeTempDir('m15-cache-retry-');
    writeFile(wsDir, 'nulweld.json', {
      workspace: { scope: 'acme', cache: { enabled: true } },
      imports: {},
    });
    writeFile(wsDir, 'apps/web/project.json', {
      name: 'web',
      projectType: 'application',
      runtime: 'browser',
    });
    writeFile(wsDir, 'apps/web/index.html', '<!doctype html><html><body>ok</body></html>');
    writeFile(wsDir, 'dist/apps/web/index.html', '<!doctype html><html><body>built</body></html>');

    const ws = loadWorkspace(wsDir, { rootDir: wsDir });
    const graph = buildProjectGraph(ws);
    const target = ws.projects.web.targets.build;

    // 1. Baseline hash vs transient EBUSY/EPERM during computeCliFingerprint()
    const baselineHash = computeTaskHash(ws, graph, { projectName: 'web', targetName: 'build', target });
    const origReadFileSync = fs.readFileSync;
    let readFaults = 0;
    fs.readFileSync = function patchedRead(filePath, ...rest) {
      if (readFaults < 2 && typeof filePath === 'string' && filePath.includes('nulweld.mjs')) {
        readFaults++;
        const err = new Error('transient read lock');
        err.code = readFaults === 1 ? 'EBUSY' : 'EPERM';
        throw err;
      }
      return origReadFileSync.call(this, filePath, ...rest);
    };
    let retriedHash;
    try {
      retriedHash = computeTaskHash(ws, graph, { projectName: 'web', targetName: 'build', target });
    } finally {
      fs.readFileSync = origReadFileSync;
    }
    assert.equal(readFaults, 2, 'Expected injected transient read errors to trigger');
    assert.equal(retriedHash, baselineHash, 'Transient read lock during CLI fingerprinting must not alter task hash');

    // 2. Transient EPERM/EACCES/EBUSY on writeCacheEntry() when finalDir does NOT yet exist
    const origRenameSync = fs.renameSync;
    let writeRenameFaults = 0;
    fs.renameSync = function patchedRename(src, dest) {
      if (writeRenameFaults < 3 && typeof dest === 'string' && dest.endsWith(baselineHash)) {
        writeRenameFaults++;
        const err = new Error('transient Windows AV lock');
        err.code = writeRenameFaults === 1 ? 'EPERM' : writeRenameFaults === 2 ? 'EBUSY' : 'EACCES';
        throw err;
      }
      return origRenameSync.call(this, src, dest);
    };
    let wrote = false;
    try {
      wrote = writeCacheEntry(ws, baselineHash, {
        meta: { project: 'web', target: 'build' },
        stdout: 'ok\n',
        stderr: '',
        outputs: ['dist/apps/web'],
      });
    } finally {
      fs.renameSync = origRenameSync;
    }
    assert.equal(writeRenameFaults, 3, 'Expected all 3 transient rename faults to be retried');
    assert.equal(wrote, true, 'writeCacheEntry must succeed after transient EPERM/EBUSY/EACCES clears');
    const cached = readCacheEntry(ws, baselineHash);
    assert.ok(cached, 'Cache entry must be readable after retried publish');

    // 3. Collision with an existing INCOMPLETE finalDir (both EEXIST/ENOTEMPTY and Windows EPERM)
    const staleHash = 'a'.repeat(64);
    const staleFinal = path.join(wsDir, '.nulweld', 'cache', staleHash);
    fs.mkdirSync(staleFinal, { recursive: true });
    fs.writeFileSync(path.join(staleFinal, 'partial.tmp'), 'incomplete', 'utf8');

    const wroteOverStale = writeCacheEntry(ws, staleHash, {
      meta: { project: 'web', target: 'build' },
      stdout: 'recovered\n',
      stderr: '',
      outputs: ['dist/apps/web'],
    });
    assert.equal(wroteOverStale, true, 'writeCacheEntry must replace incomplete collision directory cleanly');
    const recoveredEntry = readCacheEntry(ws, staleHash);
    assert.ok(recoveredEntry && recoveredEntry.stdout === 'recovered\n');

    // 4. Transient EBUSY/EPERM on restoreCacheOutputs() (both backup swap and staged swap)
    writeFile(wsDir, 'dist/apps/web/index.html', '<!doctype html><html><body>stale</body></html>');
    let restoreRenameFaults = 0;
    fs.renameSync = function patchedRestoreRename(src, dest) {
      if (restoreRenameFaults < 2 && typeof dest === 'string' && dest.includes('dist')) {
        restoreRenameFaults++;
        const err = new Error('transient restore lock');
        err.code = restoreRenameFaults === 1 ? 'EBUSY' : 'EPERM';
        throw err;
      }
      return origRenameSync.call(this, src, dest);
    };
    let restored = false;
    try {
      restored = restoreCacheOutputs(ws, cached, ['dist/apps/web']);
    } finally {
      fs.renameSync = origRenameSync;
    }
    assert.equal(restoreRenameFaults, 2, 'Expected injected transient restore rename faults to trigger');
    assert.equal(restored, true, 'restoreCacheOutputs must succeed after transient rename locks clear');
    assert.ok(
      fs.readFileSync(path.join(wsDir, 'dist', 'apps', 'web', 'index.html'), 'utf8').includes('built'),
      'Restored output content must match cached artifact',
    );
  });

  it('M-16: scanBalanced handles self-closing JSX spread elements and `/` in JSX text inside generic arrow default parameters', () => {
    // 1. Self-closing JSX spread `<Icon {...props} />` and `<Icon a={1} {...props} />`
    const src1 = 'export const List = <T,>(items: T[], icon = <Icon {...props} />, icon2 = <Icon a={1} {...props} />) => <div>{icon}{icon2}</div>;';
    const js1 = compileTsx(src1, 't1.tsx');
    assert.ok(js1.includes('h(Icon, Object.assign({}, props))'), `Spread JSX default param failed: ${js1}`);
    assert.ok(js1.includes('h(Icon, Object.assign({ a: 1 }, props))'), `Mixed attr + spread JSX failed: ${js1}`);
    assert.ok(js1.includes('h("div", null, icon, icon2)'), `Arrow body failed: ${js1}`);
    assert.ok(!/<Icon\b|<div\b/.test(js1), `Raw JSX leaked: ${js1}`);

    // 2. JSX text containing `( / )` inside `<span>`, `<div>` (valid regex flag letters d/i/v!), and `<>`
    const src2 = [
      'export const Sep1 = <T,>(items: T[], sep = <span>( / )</span>) => <div>{sep}</div>;',
      'export const Sep2 = <T,>(items: T[], sep = <div>( / )</div>) => <section>{sep}</section>;',
      'export const Sep3 = <T,>(items: T[], sep = <> ( / ) </>) => <p>{sep}</p>;',
      'export const Sep4 = <T,>(items: T[], sep = <div>(a = / )</div>) => <article>{sep}</article>;',
      'export const Sep5 = <T,>(items: T[], sep = <span>don\'t (</span>) => <main>{sep}</main>;',
    ].join('\n');
    const js2 = compileTsx(src2, 't2.tsx');
    assert.ok(js2.includes('h("span", null, "( / )")'), `span ( / ) failed: ${js2}`);
    assert.ok(js2.includes('h("div", null, "( / )")'), `div ( / ) failed: ${js2}`);
    assert.ok(js2.includes('h(Fragment, null, " ( / ) ")'), `fragment ( / ) failed: ${js2}`);
    assert.ok(js2.includes('h("div", null, "(a = / )")'), `div (a = / ) failed: ${js2}`);
    assert.ok(js2.includes('h("span", null, "don\'t (")'), `apostrophe + unbalanced paren failed: ${js2}`);
    assert.ok(!/<span\b|<div\b|<section\b|<p\b|<article\b|<main\b/.test(js2), `Raw JSX leaked: ${js2}`);

    // 3. Real regex literals starting with `/>/g` and `< /foo/` and nested generic arrows still work cleanly
    const src3 = [
      'export const Clean = <T,>(s: string, out = s.replace(/>/g, "&gt;"), re = /</g) => <span>{out}{re.source}</span>;',
      'export const Nested = <T,>(cb = <U extends string>(u: U) => u) => <U>{cb("ok")}</U>;',
      'export const GenericTag = <T,>(el = <NcTable<T> {...props} />) => <div>{el}</div>;',
    ].join('\n');
    const js3 = compileTsx(src3, 't3.tsx');
    assert.ok(js3.includes('s.replace(/>/g, "&gt;")'), `/>/g regex corrupted: ${js3}`);
    assert.ok(js3.includes('re = /</g'), `</g regex corrupted: ${js3}`);
    assert.ok(js3.includes('h(U, null, cb("ok"))'), `Nested generic arrow corrupted: ${js3}`);
    assert.ok(js3.includes('h(NcTable, Object.assign({}, props))'), `Generic JSX tag with spread failed: ${js3}`);
  });

  it('M-17: collectBuildExternals respects project.json externals across symlinked workspace roots and Windows drive/path casing', async (t) => {
    const parent = makeTempDir('m17-externals-');
    const realWs = path.join(parent, 'real-ws');
    const linkedWs = path.join(parent, 'linked-ws');

    writeFile(realWs, 'nulweld.json', { workspace: { scope: 'acme' }, imports: {} });
    writeFile(realWs, 'apps/web/project.json', {
      name: 'web',
      projectType: 'application',
      runtime: 'browser',
      targets: {
        build: {
          options: {
            externals: ['virtual:runtime-config'],
          },
        },
      },
    });
    writeFile(
      realWs,
      'apps/web/index.html',
      '<!doctype html><html><head></head><body><script type="module" src="./main.js"></script></body></html>',
    );
    writeFile(
      realWs,
      'apps/web/main.js',
      'import cfg from "virtual:runtime-config";\nconsole.log(cfg);\n',
    );

    // Case A: Windows drive-letter / directory casing mismatch (`workspaceRoot` vs `dir`)
    if (process.platform === 'win32') {
      const appDir = path.join(realWs, 'apps', 'web');
      const altCasedAppDir =
        appDir[0] === appDir[0].toUpperCase()
          ? appDir[0].toLowerCase() + appDir.slice(1)
          : appDir[0].toUpperCase() + appDir.slice(1);
      const outWin = path.join(parent, 'dist-win');
      const resWin = await buildProject({
        dir: altCasedAppDir,
        out: outWin,
        workspaceRoot: realWs,
        silent: true,
      });
      assert.ok(resWin.files.length > 0, 'Build with alternate Windows drive casing must honor project.json externals');
    }

    // Case B: Symlinked/junctioned workspace root vs real appDir
    try {
      fs.symlinkSync(realWs, linkedWs, DIR_LINK_TYPE);
    } catch (err) {
      t.skip(`Symlinks/junctions unavailable: ${err.code || err.message}`);
      return;
    }
    const outLink = path.join(parent, 'dist-link');
    const resLink = await buildProject({
      dir: path.join(linkedWs, 'apps', 'web'),
      out: outLink,
      workspaceRoot: realWs,
      silent: true,
    });
    assert.ok(resLink.files.length > 0, 'Build across symlinked appDir & real workspaceRoot must honor project.json externals');

    // Negative assertion (M-12): Step 4b must STILL run across symlinked appDir and fail on an un-externalized missing import
    writeFile(
      realWs,
      'apps/web/main.js',
      'import cfg from "virtual:runtime-config";\nimport { missing } from "./does-not-exist.js";\nconsole.log(cfg, missing);\n',
    );
    await assert.rejects(
      () =>
        buildProject({
          dir: path.join(linkedWs, 'apps', 'web'),
          out: path.join(parent, 'dist-link-fail'),
          workspaceRoot: realWs,
          silent: true,
        }),
      /unresolved import[\s\S]*\.\/does-not-exist\.js/i,
      'Step 4b must fail on un-externalized missing relative imports even when appDir is symlinked',
    );
  });

  it('M-18: BuildProjectOptions in packages/cli/index.d.ts declares `externals?: string | string[]`', () => {
    const dts = fs.readFileSync(path.join(REPO_ROOT, 'packages', 'cli', 'index.d.ts'), 'utf8');
    const match = /export interface BuildProjectOptions\s*\{([\s\S]*?)\}/.exec(dts);
    assert.ok(match, 'BuildProjectOptions interface must exist in packages/cli/index.d.ts');
    assert.match(
      match[1],
      /\bexternals\?\s*:\s*string\s*\|\s*string\[\]\s*;/,
      `Expected externals?: string | string[]; in BuildProjectOptions, got:\n${match[0]}`,
    );
  });

  it('M-19: builder step 4b uses scanHtmlTags (ignores commented-out import maps and supports .htm & `</script >`)', async () => {
    // 1. Commented-out import map MUST NOT suppress unresolved-import build failure
    const wsComment = makeTempDir('m19-comment-');
    writeFile(wsComment, 'nulweld.json', { imports: {} });
    writeFile(
      wsComment,
      'app/index.html',
      [
        '<!doctype html><html><head>',
        '<!-- <script type="importmap">{"imports":{"ghost-pkg":"/ghost.js"}}</script> -->',
        '</head><body><script type="module" src="./main.js"></script></body></html>',
      ].join('\n'),
    );
    writeFile(wsComment, 'app/main.js', 'import x from "ghost-pkg";\nconsole.log(x);\n');

    await assert.rejects(
      () =>
        buildProject({
          dir: path.join(wsComment, 'app'),
          out: path.join(wsComment, 'dist'),
          workspaceRoot: wsComment,
          silent: true,
        }),
      /unresolved import[\s\S]*ghost-pkg/i,
      'Commented-out <script type="importmap"> must NOT suppress unresolved import detection',
    );

    // 2. Real `.htm` file with `</script >` (trailing whitespace before `>`) and quoted `>` in attrs MUST be recognized
    const wsHtm = makeTempDir('m19-htm-');
    writeFile(wsHtm, 'nulweld.json', { imports: {} });
    writeFile(
      wsHtm,
      'app/index.htm',
      [
        '<!doctype html><html><head>',
        '<script data-note="a>b" type="importmap">{"imports":{"custom-mod":"/runtime-mod.js"}}</script >',
        '</head><body><script type="module" src="./main.js"></script></body></html>',
      ].join('\n'),
    );
    writeFile(wsHtm, 'app/main.js', 'import m from "custom-mod";\nconsole.log(m);\n');

    const built = await buildProject({
      dir: path.join(wsHtm, 'app'),
      out: path.join(wsHtm, 'dist'),
      workspaceRoot: wsHtm,
      silent: true,
    });
    assert.ok(built.files.some((f) => f.original === '/index.htm'));
  });

  it('L-6: tagSetMatchesPattern does not throw TypeError on non-string boundary tag rule entries', () => {
    const ws = makeTempDir('l6-nonstring-tags-');
    writeFile(ws, 'nulweld.json', {
      workspace: {
        scope: 'acme',
        boundaries: {
          enforce: true,
          rules: [
            { sourceTag: 'scope:web', notDependOnLibsWithTags: [null, 123, { bad: true }, 'scope:secret'] },
            { sourceTag: 'scope:ok', onlyDependOnLibsWithTags: [null, 42, 'scope:shared'] },
          ],
        },
      },
      imports: {},
    });
    writeFile(ws, 'libs/secret/project.json', {
      name: 'secret',
      projectType: 'library',
      runtime: 'isomorphic',
      importPath: '@acme/secret',
      tags: ['type:lib', 'runtime:isomorphic', 'scope:secret'],
    });
    writeFile(ws, 'libs/secret/index.ts', 'export const s = 1;\n');
    writeFile(ws, 'libs/shared/project.json', {
      name: 'shared',
      projectType: 'library',
      runtime: 'isomorphic',
      importPath: '@acme/shared',
      tags: ['type:lib', 'runtime:isomorphic', 'scope:shared'],
    });
    writeFile(ws, 'libs/shared/index.ts', 'export const sh = 1;\n');
    writeFile(ws, 'apps/web/project.json', {
      name: 'web',
      projectType: 'application',
      runtime: 'browser',
      tags: ['type:app', 'runtime:browser', 'scope:web'],
    });
    writeFile(ws, 'apps/web/main.ts', 'import { s } from "@acme/secret";\nconsole.log(s);\n');
    writeFile(ws, 'apps/ok/project.json', {
      name: 'ok',
      projectType: 'application',
      runtime: 'browser',
      tags: ['type:app', 'runtime:browser', 'scope:ok'],
    });
    writeFile(ws, 'apps/ok/main.ts', 'import { sh } from "@acme/shared";\nconsole.log(sh);\n');

    const loaded = loadWorkspace(ws, { rootDir: ws });
    // Must not throw TypeError on non-string entries, and must still enforce valid string patterns
    const webRes = checkWorkspaceBoundaries(loaded, { projects: ['web'] });
    assert.equal(webRes.ok, false);
    assert.ok(webRes.violations.some((v) => v.type === 'boundary_tag_constraint' && v.targetProject === 'secret'));

    const okRes = checkWorkspaceBoundaries(loaded, { projects: ['ok'] });
    assert.equal(okRes.ok, true, JSON.stringify(okRes.violations));
  });

  it('L-7: isTsGenericTypeParams does not misparse <in>/<out>/<const> JSX elements with attributes followed by (a) => b', () => {
    const jsxCases = [
      ['const a = <in foo="bar">(a) => b</in>;', 'h("in", { foo: "bar" }, "(a) => b")'],
      ['const b = <out id="x">(a) => b</out>;', 'h("out", { id: "x" }, "(a) => b")'],
      ['const c = <const mode="fast">(a) => b</const>;', 'h("const", { mode: "fast" }, "(a) => b")'],
      ['const d = <in disabled>(a) => b</in>;', 'h("in", { disabled: true }, "(a) => b")'],
      ['const e = <out x={1}>(a) => b</out>;', 'h("out", { x: 1 }, "(a) => b")'],
      ['const f = <in out>(a) => b</in>;', 'h("in", { out: true }, "(a) => b")'],
    ];
    for (const [src, expected] of jsxCases) {
      const out = transformJsx(src, { filename: 'l7.tsx' });
      assert.ok(out.includes(expected), `Failed for ${src}\nExpected: ${expected}\nGot: ${out}`);
    }

    // Genuine TS generic arrows with `const`/`in`/`out` modifiers (including defaults and JSX body) must still work
    const genericCases = [
      ['const g1 = <const T>(x: T) => <div>{String(x)}</div>;', '<const T>(x: T) => h("div", null, String(x))'],
      ['const g2 = <const T = string>(x: T) => <span>{x}</span>;', '<const T = string>(x: T) => h("span", null, x)'],
      ['const g3 = <in out T>(x: T) => <p>{String(x)}</p>;', '<in out T>(x: T) => h("p", null, String(x))'],
      ['const g4 = <const T>(x: T) => <const>{String(x)}</const>;', '<const T>(x: T) => h("const", null, String(x))'],
    ];
    for (const [src, expected] of genericCases) {
      const out = transformJsx(src, { filename: 'l7-gen.tsx' });
      assert.ok(out.includes(expected), `Generic arrow broken for ${src}\nExpected: ${expected}\nGot: ${out}`);
    }
  });
});
