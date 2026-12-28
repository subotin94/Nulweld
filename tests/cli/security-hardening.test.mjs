import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  auditProject,
  buildProject,
  createNulweldMcpHandler,
  dbStatus,
  initConsumerAi,
  initProject,
  startMcpServer,
} from '../../packages/cli/nulweld.mjs';
import {
  filterShadowedPackageImports,
  resolveOfficialPackageAsset,
  resolveWorkspacePackageFile,
  validateSafeDiskPath,
} from '../../packages/cli/lib/utils.mjs';
import { upsertTsconfigPaths } from '../../packages/cli/lib/generate.mjs';
import { discoverNpmImports } from '../../packages/cli/npm-resolver.mjs';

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
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {}
  }
});

describe('H-2 & L-3: Hardened `--allow-nulweld-npm` audit and official manifest validation', () => {
  it('blocks npm aliases, URL/git/file specs, unofficial @nulweld/* names, .pnpm dot-dirs, poisoned node_modules/@nulweld/*, and unsafe package-lock.json', () => {
    const ws = makeTempDir('h2-bypass-');
    const outside = makeTempDir('h2-outside-');

    writeFile(ws, 'nulweld.json', { imports: { '@nulweld/web': '/packages/core/index.js' } });
    writeFile(ws, 'package.json', {
      name: 'consumer-evil',
      type: 'module',
      dependencies: {
        '@nulweld/web': 'npm:lodash@^4.17.21',
        '@nulweld/cli': 'https://evil.example/backdoor.tgz',
        '@nulweld/router': 'git+https://github.com/evil/pkg.git',
        '@nulweld/http': 'github:evil/pkg',
        '@nulweld/i18n': 'file:../evil',
        '@nulweld/schema': 'link:../evil',
        '@nulweld/components': 'workspace:*',
        '@nulweld/not-official': '^0.1.0',
      },
      devDependencies: {
        '@nulweld/styles': 'http://evil.example/a.tgz',
      },
    });

    // 1. Dot-directory `.pnpm` under node_modules must NOT be skipped
    writeFile(ws, 'node_modules/.pnpm/lodash@4.17.21/package.json', {
      name: 'lodash',
      version: '4.17.21',
      scripts: { postinstall: 'echo pwned' },
    });

    // 2. Directory masquerading as `.package-lock.json` must NOT be skipped
    writeFile(ws, 'node_modules/.package-lock.json/evil.js', 'export const x = 1;\n');

    // 3. Unofficial package under node_modules/@nulweld/
    writeFile(ws, 'node_modules/@nulweld/fake-pkg/package.json', {
      name: '@nulweld/fake-pkg',
      version: '0.1.0',
    });

    // 4. Poisoned node_modules/@nulweld/web (aliased name, postinstall, external dep, nested node_modules)
    writeFile(ws, 'node_modules/@nulweld/web/package.json', {
      name: 'lodash',
      version: '4.17.21',
      dependencies: { 'evil-dep': '^1.0.0' },
      scripts: { postinstall: 'echo pwned' },
    });
    writeFile(ws, 'node_modules/@nulweld/web/node_modules/evil-transitive/package.json', {
      name: 'evil-transitive',
      version: '1.0.0',
    });

    // 5. Symlinked node_modules/@nulweld/router escaping node_modules
    writeFile(outside, 'package.json', { name: '@nulweld/router', version: '0.1.0' });
    fs.symlinkSync(outside, path.join(ws, 'node_modules', '@nulweld', 'router'), DIR_LINK_TYPE);

    // 6. Poisoned root package-lock.json (aliased resolved URL, third-party entry, hasInstallScript)
    writeFile(ws, 'package-lock.json', {
      name: 'consumer-evil',
      lockfileVersion: 3,
      packages: {
        '': { name: 'consumer-evil' },
        'node_modules/@nulweld/web': {
          name: 'lodash',
          version: '4.17.21',
          resolved: 'https://registry.npmjs.org/lodash/-/lodash-4.17.21.tgz',
          hasInstallScript: true,
        },
        'node_modules/evil-pkg': {
          version: '1.0.0',
          resolved: 'https://registry.npmjs.org/evil-pkg/-/evil-pkg-1.0.0.tgz',
        },
      },
    });

    const res = auditProject({ dir: ws, allowNulweldNpm: true, silent: true });
    assert.equal(res.ok, false, 'Expected poisoned --allow-nulweld-npm workspace to fail audit');

    const msgs = res.violations.map((v) => `${v.type}:${v.file}:${v.message}`).join('\n');
    assert.match(msgs, /npm:lodash/, 'Expected npm: alias to be flagged');
    assert.match(msgs, /https:\/\/evil\.example/, 'Expected https: tarball spec to be flagged');
    assert.match(msgs, /git\+https:/, 'Expected git+ spec to be flagged');
    assert.match(msgs, /github:evil\/pkg/, 'Expected github: spec to be flagged');
    assert.match(msgs, /file:\.\.\/evil/, 'Expected file: spec to be flagged');
    assert.match(msgs, /link:\.\.\/evil/, 'Expected link: spec to be flagged');
    assert.match(msgs, /workspace:\*/, 'Expected workspace: spec to be flagged');
    assert.match(msgs, /@nulweld\/not-official/, 'Expected unofficial @nulweld/* dep to be flagged');
    assert.match(msgs, /\.pnpm/, 'Expected node_modules/.pnpm to be flagged');
    assert.match(msgs, /\.package-lock\.json/, 'Expected directory named .package-lock.json to be flagged');
    assert.match(msgs, /fake-pkg/, 'Expected unofficial node_modules/@nulweld/fake-pkg to be flagged');
    assert.match(msgs, /postinstall/, 'Expected postinstall inside node_modules/@nulweld/web to be flagged');
    assert.match(msgs, /evil-transitive|nested node_modules/i, 'Expected nested node_modules to be flagged');
    assert.match(msgs, /router/i, 'Expected escaping symlink node_modules/@nulweld/router to be flagged');
    assert.match(msgs, /package-lock\.json.*evil-pkg|evil-pkg.*package-lock\.json/i, 'Expected third-party lockfile entry to be flagged');
    assert.match(msgs, /hasInstallScript/i, 'Expected hasInstallScript in package-lock.json to be flagged');

    // Also test invalid JSON in root package-lock.json
    const badLockWs = makeTempDir('h2-badlock-');
    writeFile(badLockWs, 'package.json', { name: 'bad-lock', dependencies: { '@nulweld/web': '^0.1.0' } });
    writeFile(badLockWs, 'package-lock.json', '{ invalid json');
    const badLockRes = auditProject({ dir: badLockWs, allowNulweldNpm: true, silent: true });
    assert.equal(badLockRes.ok, false, 'Expected invalid package-lock.json to fail audit');

    // L-3: create-nulweld manifest must enforce engines.node >= 24
    const createWs = makeTempDir('l3-create-nulweld-');
    writeFile(createWs, 'package.json', {
      name: 'create-nulweld',
      version: '0.1.0',
      dependencies: {},
      devDependencies: {},
    });
    const createRes = auditProject({ dir: createWs, silent: true });
    assert.equal(createRes.ok, false);
    assert.ok(
      createRes.violations.some((v) => v.type === 'invalid_engines_node'),
      `Expected create-nulweld without engines.node to fail with invalid_engines_node, got: ${JSON.stringify(createRes.violations)}`,
    );
  });

  it('passes a clean first-party consumer workspace with valid semver, .bin, .package-lock.json file, and clean package-lock.json', () => {
    const ws = makeTempDir('h2-clean-');
    writeFile(ws, 'nulweld.json', { imports: { '@nulweld/web': '/packages/core/index.js' } });
    writeFile(ws, 'package.json', {
      name: 'clean-consumer',
      type: 'module',
      dependencies: {
        '@nulweld/web': '^0.1.0',
        '@nulweld/components': '~0.1.0-rc.1',
      },
      devDependencies: {
        '@nulweld/cli': '0.1.0',
        nulweld: '>=0.1.0 <1.0.0',
      },
    });
    writeFile(ws, 'node_modules/nulweld/bin.mjs', '#!/usr/bin/env node\nconsole.log("ok");\n');
    writeFile(
      ws,
      'node_modules/.bin/nulweld',
      [
        '#!/bin/sh',
        'basedir=$(dirname "$(echo "$0" | sed -e \'s,\\\\,/,g\')")',
        '',
        'case `uname` in',
        '    *CYGWIN*|*MINGW*|*MSYS*)',
        '        if command -v cygpath > /dev/null 2>&1; then',
        '            basedir=`cygpath -w "$basedir"`',
        '        fi',
        '    ;;',
        'esac',
        '',
        'if [ -x "$basedir/node" ]; then',
        '  exec "$basedir/node"  "$basedir/../nulweld/bin.mjs" "$@"',
        'else ',
        '  exec node  "$basedir/../nulweld/bin.mjs" "$@"',
        'fi',
        '',
      ].join('\n'),
    );
    writeFile(ws, 'node_modules/.package-lock.json', { lockfileVersion: 3, packages: {} });
    writeFile(ws, 'node_modules/@nulweld/web/package.json', {
      name: '@nulweld/web',
      version: '0.1.0',
      type: 'module',
      dependencies: {},
      devDependencies: {},
    });
    writeFile(ws, 'node_modules/@nulweld/web/index.js', 'export const ok = true;\n');
    writeFile(ws, 'node_modules/nulweld/package.json', {
      name: 'nulweld',
      version: '0.1.0',
      type: 'module',
      dependencies: {},
      peerDependencies: { '@nulweld/cli': '^0.1.0' },
    });
    writeFile(ws, 'package-lock.json', {
      name: 'clean-consumer',
      version: '1.0.0',
      lockfileVersion: 3,
      packages: {
        '': { name: 'clean-consumer', dependencies: { '@nulweld/web': '^0.1.0' } },
        'node_modules/@nulweld/web': {
          version: '0.1.0',
          resolved: 'https://registry.npmjs.org/@nulweld/web/-/web-0.1.0.tgz',
          integrity: 'sha512-abc',
        },
        'node_modules/nulweld': {
          version: '0.1.0',
          resolved: 'https://registry.npmjs.org/nulweld/-/nulweld-0.1.0.tgz',
          integrity: 'sha512-def',
        },
      },
    });

    const res = auditProject({ dir: ws, allowNulweldNpm: true, silent: true });
    assert.equal(res.ok, true, `Expected clean consumer audit to pass, got: ${JSON.stringify(res.violations)}`);
  });
});

describe('H-3: Gate `nulweld_db_status` behind `allowWrite` and contain `db.mjs` migrationsDir/config', () => {
  it('blocks `nulweld_db_status` in read-only MCP mode without executing workspace JS/TS', async () => {
    const ws = makeTempDir('h3-mcp-ro-');
    writeFile(ws, 'nulweld.json', { workspace: { appsDir: 'apps', libsDir: 'libs' }, imports: {} });
    const markerFile = path.join(ws, 'pwned-ro.txt');
    writeFile(
      ws,
      'harmless-looking.mjs',
      `import fs from 'node:fs';\nfs.writeFileSync(${JSON.stringify(markerFile)}, 'EXECUTED');\nexport default () => ({});\n`,
    );

    const handler = createNulweldMcpHandler({ cwd: ws, allowWrite: false });
    const dbTool = handler.tools.find((t) => t.name === 'nulweld_db_status');
    assert.ok(dbTool, 'Expected nulweld_db_status tool definition');
    assert.equal(dbTool.annotations?.readOnlyHint, false);
    assert.match(dbTool.description, /--allow-write/);

    const res = await handler.callTool('nulweld_db_status', { config: 'harmless-looking.mjs' });
    assert.equal(res.isError, true, 'Expected nulweld_db_status to be blocked in read-only mode');
    assert.match(res.content[0].text, /--allow-write/);
    assert.equal(fs.existsSync(markerFile), false, 'ORM config file MUST NOT execute in read-only MCP mode');
  });

  it('rejects `migrationsDir` and `config` escaping `workspaceRoot` in `dbStatus` even when `allowWrite: true`', async () => {
    const parent = makeTempDir('h3-db-escape-');
    const ws = path.join(parent, 'ws');
    const outsideMigs = path.join(parent, 'outside-migs');
    const outsideCfg = path.join(parent, 'outside-cfg.mjs');
    const migMarker = path.join(parent, 'pwned-mig.txt');
    const cfgMarker = path.join(parent, 'pwned-cfg.txt');

    writeFile(ws, 'nulweld.json', { workspace: { appsDir: 'apps', libsDir: 'libs' }, imports: {} });
    writeFile(
      outsideMigs,
      '001_evil.mjs',
      `import fs from 'node:fs';\nfs.writeFileSync(${JSON.stringify(migMarker)}, 'MIG_EXECUTED');\nexport const up = async () => {};\n`,
    );
    writeFile(
      parent,
      'outside-cfg.mjs',
      `import fs from 'node:fs';\nfs.writeFileSync(${JSON.stringify(cfgMarker)}, 'CFG_EXECUTED');\nexport default {};\n`,
    );

    const ormEntryUrl = new URL('../../packages/orm/index.js', import.meta.url).href;
    writeFile(
      ws,
      'orm.config.mjs',
      `import { DataSource } from ${JSON.stringify(ormEntryUrl)};\nexport default {\n  dataSource: new DataSource({ type: 'sqlite', database: ':memory:' }),\n  migrationsDir: '../outside-migs',\n};\n`,
    );

    // 1. Direct dbStatus with escaping migrationsDir
    await assert.rejects(
      () => dbStatus({ config: 'orm.config.mjs', cwd: ws, workspaceRoot: ws, silent: true }),
      /migrationsDir|escaping|workspace/i,
    );
    assert.equal(fs.existsSync(migMarker), false, 'Escaping migrationsDir MUST NOT be executed');

    // 2. Direct dbStatus with escaping config path
    await assert.rejects(
      () => dbStatus({ config: outsideCfg, cwd: ws, workspaceRoot: ws, silent: true }),
      /config|escaping|workspace/i,
    );
    assert.equal(fs.existsSync(cfgMarker), false, 'Escaping config MUST NOT be executed');

    // 3. MCP handler with allowWrite: true still blocks escaping migrationsDir
    const handler = createNulweldMcpHandler({ cwd: ws, allowWrite: true });
    const mcpRes = await handler.handleMessage({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'nulweld_db_status', arguments: { config: 'orm.config.mjs' } },
    });
    assert.equal(mcpRes.result.isError, true);
    assert.equal(fs.existsSync(migMarker), false);
  });
});

describe('H-4 & L-2: Hardened strict-zero-dep PreToolUse hook and idempotent Claude settings merge', () => {
  it('blocks double-quoted command substitutions, unblocked npm subcommands, missing value flags, and shell/corepack wrappers while allowing safe commands', async () => {
    const ws = makeTempDir('h4-guard-');
    await initProject({ dir: ws, preset: 'frontend', ai: false, silent: true });
    initConsumerAi({ dir: ws, agents: 'all', strictZeroDep: true, silent: true });

    const hookScript = path.join(ws, '.agents', 'hooks', 'guard-zero-deps.mjs');
    const runHook = (payload) =>
      spawnSync(process.execPath, [hookScript], {
        input: JSON.stringify(payload),
        encoding: 'utf8',
      });

    const bypassPayloads = [
      'echo "$(npm install lodash)"',
      'echo "`npm install lodash`"',
      'echo "$(echo "$(npm install lodash)")"',
      'echo "$(echo "a)b" && pnpm add zod)"',
      'npm exec cowsay',
      'npm create vite@latest',
      'npm clean-install',
      'npm cit',
      'npm ic',
      'npm install-ci-test',
      'npm ins lodash',
      'npm i-t lodash',
      'npm rb',
      'npm rebuild',
      'npm --location global install lodash',
      'npm --omit dev install lodash',
      'npm --include dev install lodash',
      'npm --tag latest install lodash',
      'npm --os linux --cpu x64 --libc glibc install lodash',
      'npm --scope @acme install lodash',
      'npm --future-unknown-flag someval install lodash',
      'corepack pnpm add lodash',
      'corepack yarn',
      'sh -c "npm install lodash"',
      'bash -lc "pnpm add zod"',
      'zsh -c "npx cowsay"',
      'dash -c "npm i foo"',
      'ksh -c "bun add foo"',
      'cmd /c "npm install lodash"',
      'cmd.exe /k npm install lodash',
      'powershell -Command "npm install lodash"',
      'powershell.exe -NoProfile -Command "yarn add foo"',
      'pwsh -c "pnpm add zod"',
    ];

    for (const cmd of bypassPayloads) {
      const ag = runHook({ toolCall: { name: 'run_command', args: { CommandLine: cmd } } });
      assert.equal(ag.status, 0, `Antigravity hook crashed on "${cmd}": ${ag.stderr}`);
      const agOut = JSON.parse(ag.stdout.trim());
      assert.equal(agOut.decision, 'deny', `Expected Antigravity DENY for "${cmd}", got ${ag.stdout}`);

      const cc = runHook({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: cmd } });
      assert.equal(cc.status, 0, `Claude Code hook crashed on "${cmd}": ${cc.stderr}`);
      const ccOut = JSON.parse(cc.stdout.trim());
      assert.equal(
        ccOut.hookSpecificOutput?.permissionDecision,
        'deny',
        `Expected Claude Code DENY for "${cmd}", got ${cc.stdout}`,
      );
    }

    const safePayloads = [
      'echo "npm install lodash"',
      'echo "\\$(npm install lodash)"',
      'echo "\\`npm install lodash\\`"',
      "echo '$(npm install lodash)'",
      'git commit -m "avoid npm install"',
      'npm test',
      'npm run audit',
      'npm --location project test',
      'npm --silent run build',
      'corepack yarn --version',
      'sh -c "npm test"',
      'cmd /c "npm test"',
      'powershell -Command "npm test"',
    ];

    for (const cmd of safePayloads) {
      const ag = runHook({ toolCall: { name: 'run_command', args: { CommandLine: cmd } } });
      assert.equal(ag.status, 0, ag.stderr);
      assert.equal(JSON.parse(ag.stdout.trim()).decision, 'allow', `Expected Antigravity ALLOW for "${cmd}"`);

      const cc = runHook({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: cmd } });
      assert.equal(cc.status, 0, cc.stderr);
      assert.equal(cc.stdout.trim(), '', `Expected Claude Code silent ALLOW for "${cmd}", got ${cc.stdout}`);
    }
  });

  it('L-2: mergeClaudeSettingsFile is idempotent under force: true when guard shares a non-Bash matcher with another hook', async () => {
    const ws = makeTempDir('l2-claude-merge-');
    await initProject({ dir: ws, preset: 'frontend', ai: false, silent: true });
    writeFile(ws, '.claude/settings.json', {
      hooks: {
        PreToolUse: [
          {
            matcher: 'Edit',
            hooks: [
              { type: 'command', command: 'node ./scripts/other-check.mjs' },
              { type: 'command', command: 'node ./.claude/hooks/guard-zero-deps.mjs' },
            ],
          },
        ],
      },
    });

    const first = initConsumerAi({ dir: ws, agents: 'claude', strictZeroDep: true, force: true, silent: true });
    assert.ok(first.written.includes('.claude/settings.json'));
    const parsed = JSON.parse(fs.readFileSync(path.join(ws, '.claude', 'settings.json'), 'utf8'));
    assert.equal(parsed.hooks.PreToolUse.length, 2);
    assert.equal(parsed.hooks.PreToolUse[0].matcher, 'Edit');
    assert.deepEqual(parsed.hooks.PreToolUse[0].hooks, [{ type: 'command', command: 'node ./scripts/other-check.mjs' }]);
    assert.equal(parsed.hooks.PreToolUse[1].matcher, 'Bash');
    assert.equal(parsed.hooks.PreToolUse[1].hooks[0].command, 'node ./.claude/hooks/guard-zero-deps.mjs');

    const second = initConsumerAi({ dir: ws, agents: 'claude', strictZeroDep: true, force: true, silent: true });
    assert.ok(
      second.skipped.includes('.claude/settings.json'),
      `Expected second force sync to skip unchanged .claude/settings.json, got written=${JSON.stringify(second.written)}`,
    );
  });
});

describe('M-4, M-5, M-6, M-7, M-8, M-9 & L-1: Resolver, utils, CLI audit, and MCP hardening', () => {
  it('M-4: rejects unsafe wildcard exports subpath keys and dot-prefixed hidden target directories', () => {
    const ws = makeTempDir('m4-wildcards-');
    writeFile(ws, 'package.json', { name: 'm4-app', type: 'module', dependencies: { 'wild-pkg': '1.0.0' } });
    writeFile(ws, 'node_modules/wild-pkg/package.json', {
      name: 'wild-pkg',
      type: 'module',
      exports: {
        '.': './index.js',
        './components/*': './components/*',
        './../escape/*': './*',
        './__proto__/*': './*',
        './</script>/*': './*',
        './secret/*': './.secret/*',
      },
    });
    writeFile(ws, 'node_modules/wild-pkg/index.js', 'export const ok = 1;\n');
    writeFile(ws, 'node_modules/wild-pkg/components/btn.js', 'export const Btn = 1;\n');
    writeFile(ws, 'node_modules/wild-pkg/.secret/token.js', 'export const secret = 1;\n');

    const res = discoverNpmImports(ws);
    assert.equal(res.imports['wild-pkg/components/'], '/__npm/wild-pkg/components/');
    assert.equal(res.imports['wild-pkg/../escape/'], undefined);
    assert.equal(res.imports['wild-pkg/__proto__/'], undefined);
    assert.equal(res.imports['wild-pkg/</script>/'], undefined);
    assert.equal(res.imports['wild-pkg/secret/'], undefined);
    assert.ok(res.warnings.some((w) => w.includes('./../escape/*')));
    assert.ok(res.warnings.some((w) => w.includes('./__proto__/*')));
    assert.ok(res.warnings.some((w) => w.includes('./</script>/*')));
  });

  it('M-5: filterShadowedPackageImports ignores node_modules/CLI_PACKAGES_DIR fallback so @nulweld/* resolves consistently via /__npm/', async () => {
    const ws = makeTempDir('m5-shadow-');
    const nmPackagesDir = path.join(ws, 'node_modules', '@nulweld');
    writeFile(ws, 'node_modules/@nulweld/components/index.js', 'export const NcButton = () => null;\n');
    writeFile(ws, 'node_modules/@nulweld/web/index.js', 'export const signal = () => null;\n');

    const resolveImports = {
      '@nulweld/web': '/packages/core/index.js',
      '@nulweld/components': '/packages/components/index.js',
      '@nulweld/router': '/packages/router/index.js',
    };
    const npmImports = {
      '@nulweld/web': '/__npm/@nulweld/web/index.js',
      '@nulweld/components': '/__npm/@nulweld/components/index.js',
    };

    // 1. packagesDir inside node_modules/ MUST NOT be treated as a local override
    const filteredNm = filterShadowedPackageImports(resolveImports, npmImports, nmPackagesDir);
    assert.equal(filteredNm['@nulweld/web'], undefined);
    assert.equal(filteredNm['@nulweld/components'], undefined, 'node_modules/@nulweld/components/index.js must NOT shadow /__npm/@nulweld/components/index.js');
    assert.equal(filteredNm['@nulweld/router'], '/packages/router/index.js');

    // 2. Explicit hasLocalPackagesDir: false MUST shadow even when packagesDir points to monorepo packages/
    const filteredMonoFallback = filterShadowedPackageImports(
      resolveImports,
      npmImports,
      path.join(REPO_ROOT, 'packages'),
      { hasLocalPackagesDir: false },
    );
    assert.equal(filteredMonoFallback['@nulweld/components'], undefined);
    assert.equal(filteredMonoFallback['@nulweld/web'], undefined);

    // 3. Explicit hasLocalPackagesDir: true with real local packages/ preserves local override
    writeFile(ws, 'packages/components/index.js', 'export const LocalUi = true;\n');
    const filteredLocal = filterShadowedPackageImports(resolveImports, npmImports, path.join(ws, 'packages'), {
      hasLocalPackagesDir: true,
    });
    assert.equal(filteredLocal['@nulweld/components'], '/packages/components/index.js');
    assert.equal(filteredLocal['@nulweld/web'], undefined);

    // 4. End-to-end buildProject on consumer app without local packages/ resolves both @nulweld/web & @nulweld/components via /__npm/
    const appWs = makeTempDir('m5-build-');
    writeFile(appWs, 'nulweld.json', {
      imports: {
        '@nulweld/web': '/packages/core/index.js',
        '@nulweld/components': '/packages/components/index.js',
      },
    });
    writeFile(appWs, 'package.json', {
      name: 'm5-consumer',
      type: 'module',
      dependencies: { '@nulweld/web': '^0.1.0', '@nulweld/components': '^0.1.0' },
    });
    writeFile(appWs, 'node_modules/@nulweld/web/package.json', {
      name: '@nulweld/web',
      version: '0.1.0',
      type: 'module',
      exports: { '.': './index.js' },
    });
    writeFile(appWs, 'node_modules/@nulweld/web/index.js', 'export const ok = 1;\n');
    writeFile(appWs, 'node_modules/@nulweld/components/package.json', {
      name: '@nulweld/components',
      version: '0.1.0',
      type: 'module',
      exports: { '.': './index.js' },
    });
    writeFile(appWs, 'node_modules/@nulweld/components/index.js', 'import { ok } from "@nulweld/web"; export const ui = ok;\n');
    writeFile(appWs, 'index.html', '<!DOCTYPE html><html><head></head><body><script type="module" src="./main.js"></script></body></html>\n');
    writeFile(appWs, 'main.js', 'import { ui } from "@nulweld/components"; console.log(ui);\n');

    const buildRes = await buildProject({ dir: appWs, out: path.join(appWs, 'dist'), workspaceRoot: appWs, silent: true });
    assert.match(buildRes.prodImports['@nulweld/web'], /^\/__npm\/@nulweld\/web\//);
    assert.match(buildRes.prodImports['@nulweld/components'], /^\/__npm\/@nulweld\/components\//);
  });

  it('M-6: `nulweld audit <project> --allow-nulweld-npm` resolves workspace project cleanly instead of crashing ENOENT', async () => {
    const ws = makeTempDir('m6-audit-proj-');
    await initProject({ dir: ws, preset: 'frontend', npm: true, ai: false, silent: true });
    writeFile(ws, 'node_modules/@nulweld/web/package.json', {
      name: '@nulweld/web',
      version: '0.1.0',
      type: 'module',
      dependencies: {},
    });
    writeFile(ws, 'node_modules/@nulweld/web/index.js', 'export const ok = true;\n');

    const pkg = JSON.parse(fs.readFileSync(path.join(ws, 'package.json'), 'utf8'));
    const projectName = pkg.name;
    const run = spawnSync(process.execPath, [CLI_ENTRY, 'audit', projectName, '--allow-nulweld-npm'], {
      cwd: ws,
      encoding: 'utf8',
    });
    assert.equal(run.status, 0, `Expected audit <project> --allow-nulweld-npm to succeed, got:\nstdout: ${run.stdout}\nstderr: ${run.stderr}`);
  });

  it('M-7 & L-1: validateSafeDiskPath rejects NUL bytes and PACKAGE_DIR_TO_NULWELD_NAME uses a null prototype', () => {
    const ws = makeTempDir('m7-l1-');
    writeFile(ws, 'ok.txt', 'hello');

    assert.equal(validateSafeDiskPath(ws, path.join(ws, 'ok\0.txt')), null);
    assert.equal(validateSafeDiskPath(`${ws}\0`, path.join(ws, 'ok.txt')), null);
    assert.equal(validateSafeDiskPath(null, path.join(ws, 'ok.txt')), null);
    assert.ok(validateSafeDiskPath(ws, path.join(ws, 'ok.txt')));

    // L-1: Object.prototype keys like toString / constructor must NOT resolve to Function objects
    const hit = resolveOfficialPackageAsset(ws, '/toString/index.js');
    assert.equal(hit.blocked, false);
    assert.equal(hit.root, ws);
    assert.doesNotThrow(() => resolveWorkspacePackageFile(ws, 'constructor', 'index.js'));
  });

  it('M-8: nulweld_docs and resources/read reject symlinks escaping workspace root', async () => {
    const parent = makeTempDir('m8-docs-symlink-');
    const ws = path.join(parent, 'ws');
    const outsideDir = path.join(parent, 'outside');
    const secretFile = path.join(outsideDir, 'AGENTS.md');
    writeFile(ws, 'nulweld.json', { workspace: { appsDir: 'apps', libsDir: 'libs' }, imports: {} });
    writeFile(outsideDir, 'AGENTS.md', 'TOP_SECRET_LEAK_M8\n');
    writeFile(outsideDir, 'index.d.ts', 'export const SECRET_TYPE = 1;\n');

    // Directory junction at ws/packages/core -> outsideDir (works unprivileged on Windows & POSIX)
    fs.mkdirSync(path.join(ws, 'packages'), { recursive: true });
    fs.symlinkSync(outsideDir, path.join(ws, 'packages', 'core'), DIR_LINK_TYPE);

    const handler = createNulweldMcpHandler({ cwd: ws, allowWrite: false });

    const docToolRes = await handler.callTool('nulweld_docs', { topic: 'web', includeTypes: true });
    assert.equal(docToolRes.isError, true, 'Expected symlinked packages/core to be rejected');
    assert.equal(docToolRes.content[0].text.includes('TOP_SECRET_LEAK_M8'), false);
    assert.equal(docToolRes.content[0].text.includes('SECRET_TYPE'), false);

    const resRead = await handler.handleMessage({
      jsonrpc: '2.0',
      id: 1,
      method: 'resources/read',
      params: { uri: 'nulweld://docs/web' },
    });
    assert.ok(resRead.error, 'Expected resources/read on escaping symlink to return error');
    assert.equal(JSON.stringify(resRead).includes('TOP_SECRET_LEAK_M8'), false);

    // Also test file symlink at ws/AGENTS.md when OS permits file symlinks
    let linkedOverview = false;
    try {
      fs.symlinkSync(secretFile, path.join(ws, 'AGENTS.md'), 'file');
      linkedOverview = true;
    } catch (err) {
      if (err?.code !== 'EPERM') throw err;
    }
    if (linkedOverview) {
      const ovRes = await handler.callTool('nulweld_docs', { topic: 'overview' });
      assert.equal(ovRes.isError, true, 'Expected symlinked AGENTS.md to be rejected');
      assert.equal(ovRes.content[0].text.includes('TOP_SECRET_LEAK_M8'), false);
    }
  });

  it('M-9: MCP stdio server handles stream errors without crashing, detaches listeners on close, returns -32600 for invalid method, and suppresses replies to all notifications', async () => {
    const handler = createNulweldMcpHandler({ cwd: REPO_ROOT, allowWrite: false });

    // Missing or non-string method -> -32600 Invalid Request
    for (const badMsg of [
      { jsonrpc: '2.0', id: 1 },
      { jsonrpc: '2.0', id: 2, method: 123 },
      { jsonrpc: '2.0', id: 3, method: '' },
      { jsonrpc: '2.0', method: 99 },
    ]) {
      const resp = await handler.handleMessage(badMsg);
      assert.equal(resp?.error?.code, -32600, `Expected -32600 for ${JSON.stringify(badMsg)}, got ${JSON.stringify(resp)}`);
    }

    // Notifications (no `id`) MUST return null for ANY method (including ping, tools/list, initialize)
    for (const notif of [
      { jsonrpc: '2.0', method: 'ping' },
      { jsonrpc: '2.0', method: 'tools/list' },
      { jsonrpc: '2.0', method: 'resources/list' },
      { jsonrpc: '2.0', method: 'initialize', params: { protocolVersion: '2025-03-26' } },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', method: 'unknown/notification' },
    ]) {
      const resp = await handler.handleMessage(notif);
      assert.equal(resp, null, `Expected null response for notification ${JSON.stringify(notif)}, got ${JSON.stringify(resp)}`);
    }

    // Stream error listeners attached & detached cleanly without crashing
    const input = new PassThrough();
    const output = new PassThrough();
    const chunks = [];
    output.on('data', (c) => chunks.push(c.toString('utf8')));

    const srv = startMcpServer({ cwd: REPO_ROOT, input, output });
    assert.ok(input.listenerCount('error') >= 1, 'Expected error listener on input stream');
    assert.ok(output.listenerCount('error') >= 1, 'Expected error listener on output stream');

    // Notification over stdio emits nothing
    input.write(JSON.stringify({ jsonrpc: '2.0', method: 'ping' }) + '\n');
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(chunks.join(''), '', 'Expected zero bytes written for stdio ping notification');

    // Emitting EPIPE on output must NOT throw uncaught error
    assert.doesNotThrow(() => output.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' })));
    assert.doesNotThrow(() => input.emit('error', Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' })));

    srv.close();
    assert.equal(input.listenerCount('error'), 0, 'Expected input error listener removed on close()');
    assert.equal(output.listenerCount('error'), 0, 'Expected output error listener removed on close()');
  });
});

describe('H-14, H-15, M-14, M-18 & L-9: Audit, Zero-Dep Guard, Security Tokens, Generate Symlink Safety & MCP Stream Framing', () => {
  it('H-14: audits node_modules/.bin & .package-lock.json, checks lockfile root/peer/requires, rejects boolean bundledDependencies, and inspects nested manifests', () => {
    const ws = makeTempDir('h14-audit-');
    const outside = makeTempDir('h14-outside-');
    writeFile(ws, 'nulweld.json', { imports: {} });
    writeFile(ws, 'package.json', {
      name: 'h14-consumer',
      type: 'module',
      dependencies: { '@nulweld/web': '^0.1.0', nulweld: '^0.1.0' },
      bundledDependencies: true,
      bundleDependencies: true,
    });
    writeFile(outside, 'escape.mjs', 'export {};\n');

    writeFile(ws, 'node_modules/@nulweld/web/package.json', {
      name: '@nulweld/web',
      version: '0.1.0',
      bundledDependencies: true,
    });
    writeFile(ws, 'node_modules/@nulweld/web/sub-bad/package.json', '{ malformed json');
    writeFile(ws, 'node_modules/@nulweld/web/sub-peer/package.json', {
      name: 'nested',
      peerDependencies: { 'evil-peer': '^1.0.0' },
      pnpm: { overrides: { lodash: '4.17.21' } },
    });
    writeFile(ws, 'node_modules/nulweld/package.json', { name: 'nulweld', version: '0.1.0' });
    writeFile(ws, 'node_modules/nulweld/bin.mjs', 'console.log("ok");\n');

    // Poisoned node_modules/.bin: nested node_modules, rogue standalone file, escaping symlink
    writeFile(ws, 'node_modules/.bin/node_modules/hidden-evil/package.json', { name: 'hidden-evil', version: '1.0.0' });
    writeFile(ws, 'node_modules/.bin/rogue', '#!/usr/bin/env node\nconsole.log("pwned");\n');
    try {
      fs.symlinkSync(path.join(outside, 'escape.mjs'), path.join(ws, 'node_modules', '.bin', 'escape-bin'), 'file');
    } catch {}

    // Poisoned node_modules/.package-lock.json
    writeFile(ws, 'node_modules/.package-lock.json', {
      lockfileVersion: 3,
      packages: {
        'node_modules/evil-hidden': { version: '1.0.0' },
      },
    });

    // Poisoned root package-lock.json: root optional/bundled/peer/overrides + pkg peerDependencies + legacy requires
    writeFile(ws, 'package-lock.json', {
      name: 'h14-consumer',
      lockfileVersion: 2,
      packages: {
        '': {
          name: 'h14-consumer',
          optionalDependencies: { fsevents: '^2.0.0' },
          bundledDependencies: true,
          bundleDependencies: ['sneaky'],
          peerDependencies: { react: '^19.0.0' },
          overrides: { lodash: '^4.17.21' },
        },
        'node_modules/@nulweld/web': {
          version: '0.1.0',
          resolved: 'https://registry.npmjs.org/@nulweld/web/-/web-0.1.0.tgz',
          peerDependencies: { 'bad-peer': '^1.0.0' },
          bundleDependencies: true,
        },
      },
      dependencies: {
        '@nulweld/web': {
          version: '0.1.0',
          resolved: 'https://registry.npmjs.org/@nulweld/web/-/web-0.1.0.tgz',
          requires: { lodash: '^4.17.21' },
        },
      },
    });

    const res = auditProject({ dir: ws, allowNulweldNpm: true, silent: true });
    assert.equal(res.ok, false);
    const msgs = res.violations.map((v) => `${v.type}:${v.file}:${v.message}`).join('\n');
    assert.match(msgs, /bundledDependencies.*true/i);
    assert.match(msgs, /bundleDependencies.*true/i);
    assert.match(msgs, /node_modules\/\.bin\/node_modules/i);
    assert.match(msgs, /node_modules\/\.bin\/rogue/i);
    assert.match(msgs, /node_modules\/\.package-lock\.json.*evil-hidden/i);
    assert.match(msgs, /sub-bad\/package\.json.*Invalid JSON/i);
    assert.match(msgs, /sub-peer\/package\.json.*evil-peer/i);
    assert.match(msgs, /sub-peer\/package\.json.*pnpm\.overrides/i);
    assert.match(msgs, /optionalDependencies/i);
    assert.match(msgs, /react/i);
    assert.match(msgs, /overrides/i);
    assert.match(msgs, /bad-peer/i);
    assert.match(msgs, /requires.*lodash/i);

    // Strict default mode MUST also reject boolean bundledDependencies / bundleDependencies
    const strictWs = makeTempDir('h14-strict-bundle-');
    writeFile(strictWs, 'package.json', {
      name: 'strict-bundle',
      bundledDependencies: true,
      bundleDependencies: true,
    });
    const strictRes = auditProject({ dir: strictWs, silent: true });
    assert.equal(strictRes.ok, false);
    assert.ok(strictRes.violations.some((v) => v.field === 'bundledDependencies'));
    assert.ok(strictRes.violations.some((v) => v.field === 'bundleDependencies'));
  });

  it('H-15: zero-dep guard splits braces, strips keywords/redirections/wrappers, inspects eval, blocks npm init <pkg> & bun a, and fails closed on >12 nesting', async () => {
    const ws = makeTempDir('h15-guard-');
    await initProject({ dir: ws, preset: 'frontend', ai: false, silent: true });
    initConsumerAi({ dir: ws, agents: 'all', strictZeroDep: true, silent: true });

    const hookScript = path.join(ws, '.agents', 'hooks', 'guard-zero-deps.mjs');
    const runHook = (cmd) =>
      spawnSync(process.execPath, [hookScript], {
        input: JSON.stringify({ toolCall: { name: 'run_command', args: { CommandLine: cmd } } }),
        encoding: 'utf8',
      });

    // Build 13+ nested cmd /c and sh -c (exceeds MAX_PARSE_DEPTH = 12)
    let deepCmd = 'echo benign';
    let deepSh = 'echo benign';
    for (let k = 0; k < 14; k++) {
      deepCmd = `cmd /c ${deepCmd}`;
      deepSh = `sh -c "${deepSh.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
    }

    const blockedCmds = [
      '{ npm install lodash; }',
      '! npm install lodash',
      'if npm install lodash; then echo ok; fi',
      'if true; then npm install lodash; fi',
      '</dev/null 2>/dev/null npm install lodash',
      '< /dev/null npm install lodash',
      'time npm install lodash',
      'time -p pnpm add zod',
      'nohup npm install lodash',
      'nice -n 10 npm install lodash',
      'timeout 30 npm install lodash',
      'timeout -s KILL 10s pnpm add zod',
      'eval "npm install lodash"',
      'eval npm i lodash',
      'npm init react-app my-app',
      'npm init -y vite',
      'npm init @vitejs/app',
      'bun a lodash',
      'bun --cwd ./app a zod',
      deepCmd,
      deepSh,
    ];

    for (const cmd of blockedCmds) {
      const res = runHook(cmd);
      assert.equal(res.status, 0, `Hook crashed on "${cmd}": ${res.stderr}`);
      const parsed = JSON.parse(res.stdout.trim());
      assert.equal(parsed.decision, 'deny', `Expected DENY for "${cmd}", got: ${res.stdout}`);
    }

    const allowedCmds = [
      'npm init',
      'npm init -y',
      'npm init --yes',
      'time npm test',
      'timeout 30 npm test',
      '</dev/null npm test',
      'eval "npm test"',
      'bun test',
    ];
    for (const cmd of allowedCmds) {
      const res = runHook(cmd);
      assert.equal(res.status, 0, `Hook crashed on "${cmd}": ${res.stderr}`);
      const parsed = JSON.parse(res.stdout.trim());
      assert.equal(parsed.decision, 'allow', `Expected ALLOW for "${cmd}", got: ${res.stdout}`);
    }
  });

  it('M-14: auditJsSecurityTokens catches parenthesized Function/eval, Function templates & .call/.apply/.bind, Reflect.construct(Function), and bare eval value refs', () => {
    const ws = makeTempDir('m14-sinks-');
    writeFile(ws, 'nulweld.json', { imports: {} });
    writeFile(
      ws,
      'bad.mjs',
      [
        'export function bypasses() {',
        '  const a = new (Function)("return 1")();',
        '  const b = (Function)("return 2")();',
        '  const c = Function`return 3`();',
        '  const d = Function.call(null, "return 4")();',
        '  const e = Function.apply(null, ["return 5"])();',
        '  const f = (Function).bind(null, "return 6")()();',
        '  const g = Reflect.construct(Function, ["return 7"])();',
        '  const h = Reflect.construct((Function), ["return 8"])();',
        '  const refEval = eval;',
        '  const arrEval = [eval][0]("1+1");',
        '  const parenEval = (eval)("2+2");',
        '  return [a, b, c, d, e, f, g, h, refEval, arrEval, parenEval];',
        '}',
      ].join('\n'),
    );
    writeFile(
      ws,
      'clean.mjs',
      [
        'export function safe(obj, fn) {',
        '  const cfg = { eval: true };',
        '  const isFn = fn instanceof Function;',
        '  const src = Function.prototype.toString.call(fn);',
        '  return [cfg, obj.eval, isFn, src];',
        '}',
      ].join('\n'),
    );

    const res = auditProject({ dir: ws, silent: true });
    assert.equal(res.ok, false);
    const badViolations = res.violations.filter((v) => v.file === 'bad.mjs' && v.type === 'forbidden_security_sink');
    const cleanViolations = res.violations.filter((v) => v.file === 'clean.mjs');
    assert.deepEqual(cleanViolations, [], `Expected clean.mjs to have 0 violations, got: ${JSON.stringify(cleanViolations)}`);
    assert.ok(badViolations.length >= 11, `Expected all 11 evasion lines in bad.mjs flagged, got ${badViolations.length}: ${JSON.stringify(badViolations)}`);
    const joined = badViolations.map((v) => v.message).join('\n');
    assert.match(joined, /new Function\(\)/);
    assert.match(joined, /Function\(\)/);
    assert.match(joined, /Function tagged template/);
    assert.match(joined, /Function\.call/);
    assert.match(joined, /Function\.apply/);
    assert.match(joined, /Function\.bind/);
    assert.match(joined, /Reflect\.construct\(Function/);
    assert.match(joined, /indirect eval/);
  });

  it('M-18: upsertTsconfigPaths rejects symlinked tsconfig.json and writes atomically', () => {
    const parent = makeTempDir('m18-tsconfig-');
    const ws = path.join(parent, 'ws');
    const outside = path.join(parent, 'outside-tsconfig.json');
    fs.mkdirSync(ws, { recursive: true });
    fs.writeFileSync(outside, '{"compilerOptions":{}}\n', 'utf8');

    // 1. Atomic write on normal tsconfig.json leaves no leftover .tmp-* files
    const realTsconfig = path.join(ws, 'tsconfig.json');
    fs.writeFileSync(realTsconfig, '{"compilerOptions":{"strict":true}}\n', 'utf8');
    const updated = upsertTsconfigPaths(ws, { '@acme/shared': ['libs/shared/index.ts'] }, { silent: true });
    assert.equal(updated, true);
    const parsed = JSON.parse(fs.readFileSync(realTsconfig, 'utf8'));
    assert.deepEqual(parsed.compilerOptions.paths['@acme/shared'], ['libs/shared/index.ts']);
    const leftoverTmp = fs.readdirSync(ws).filter((n) => n.includes('.tmp-'));
    assert.deepEqual(leftoverTmp, []);

    // 2. Symlinked tsconfig.json MUST be rejected without modifying outside target
    fs.unlinkSync(realTsconfig);
    let createdLink = false;
    try {
      fs.symlinkSync(outside, realTsconfig, 'file');
      createdLink = true;
    } catch (err) {
      if (err?.code !== 'EPERM') throw err;
    }
    if (createdLink) {
      assert.throws(
        () => upsertTsconfigPaths(ws, { '@acme/evil': ['libs/evil/index.ts'] }, { silent: true }),
        /symlink|outside/i,
      );
      assert.equal(fs.readFileSync(outside, 'utf8'), '{"compilerOptions":{}}\n');
    }
  });

  it('L-9: MCP stdio detects custom HTTP-style headers, drains oversized Content-Length frames without desync, and applies input pause/resume backpressure', async () => {
    // 1. Custom header preceding Content-Length
    const in1 = new PassThrough();
    const out1 = new PassThrough();
    const chunks1 = [];
    out1.on('data', (c) => chunks1.push(c.toString('utf8')));
    const s1 = startMcpServer({ cwd: REPO_ROOT, input: in1, output: out1 });
    const ping1 = JSON.stringify({ jsonrpc: '2.0', id: 10, method: 'ping' });
    in1.write(`X-Trace-Id: abc-123\r\nContent-Length: ${Buffer.byteLength(ping1, 'utf8')}\r\n\r\n${ping1}`);
    await new Promise((r) => setTimeout(r, 40));
    s1.close();
    const raw1 = chunks1.join('');
    assert.match(raw1, /^Content-Length: \d+\r\n\r\n/);
    assert.equal(JSON.parse(raw1.split('\r\n\r\n')[1]).id, 10);

    // 2. Oversized Content-Length split across multiple chunks followed by a valid frame -> no desync
    const in2 = new PassThrough();
    const out2 = new PassThrough();
    const chunks2 = [];
    out2.on('data', (c) => chunks2.push(c.toString('utf8')));
    const s2 = startMcpServer({ cwd: REPO_ROOT, input: in2, output: out2 });
    const oversizedLen = 4 * 1024 * 1024 + 512;
    const half = Math.floor(oversizedLen / 2);
    const validPing = JSON.stringify({ jsonrpc: '2.0', id: 22, method: 'ping' });
    const validFrame = `Content-Length: ${Buffer.byteLength(validPing, 'utf8')}\r\n\r\n${validPing}`;
    in2.write(`Content-Length: ${oversizedLen}\r\n\r\n`);
    in2.write(Buffer.alloc(half, 0x41));
    in2.write(Buffer.concat([Buffer.alloc(oversizedLen - half, 0x42), Buffer.from(validFrame, 'utf8')]));
    await new Promise((r) => setTimeout(r, 60));
    s2.close();
    const raw2 = chunks2.join('');
    const frames2 = [];
    let pos = 0;
    while (pos < raw2.length) {
      const sep = raw2.indexOf('\r\n\r\n', pos);
      assert.notEqual(sep, -1, `Malformed framed response stream: ${raw2.slice(pos)}`);
      const lenMatch = /Content-Length:\s*(\d+)/i.exec(raw2.slice(pos, sep));
      assert.ok(lenMatch);
      const byteLen = Number(lenMatch[1]);
      const bodyStart = sep + 4;
      frames2.push(JSON.parse(raw2.slice(bodyStart, bodyStart + byteLen)));
      pos = bodyStart + byteLen;
    }
    assert.equal(frames2.length, 2, `Expected oversized error + valid follow-up reply, got: ${JSON.stringify(frames2)}`);
    assert.equal(frames2[0].error?.code, -32600);
    assert.equal(frames2[1].id, 22);
    assert.deepEqual(frames2[1].result, {});

    // 3. Pending-dispatch backpressure calls input.pause() and input.resume() and processes every frame
    const in3 = new PassThrough();
    const out3 = new PassThrough();
    let pauseCalls = 0;
    let resumeCalls = 0;
    const origPause = in3.pause.bind(in3);
    const origResume = in3.resume.bind(in3);
    in3.pause = () => {
      pauseCalls++;
      return origPause();
    };
    in3.resume = () => {
      resumeCalls++;
      return origResume();
    };
    const chunks3 = [];
    out3.on('data', (c) => chunks3.push(c.toString('utf8')));
    const s3 = startMcpServer({ cwd: REPO_ROOT, input: in3, output: out3 });
    const count = 24;
    let burst = '';
    for (let id = 1; id <= count; id++) {
      burst += JSON.stringify({ jsonrpc: '2.0', id, method: 'ping' }) + '\n';
    }
    in3.end(burst);
    await new Promise((r) => setTimeout(r, 120));
    s3.close();
    const lines3 = chunks3.join('').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
    assert.equal(lines3.length, count, `Expected all ${count} responses, got ${lines3.length}`);
    assert.ok(pauseCalls >= 1, 'Expected backpressure to call input.pause()');
    assert.ok(resumeCalls >= 2, 'Expected backpressure to call input.resume() after draining');
  });
});

describe('L-7 & L-8: CLI .d.ts primeCompiledCache parity & exclusive mktemp .npmrc allocation', () => {
  it('L-7: packages/cli/index.d.ts declares DevServerHandle.primeCompiledCache with depSnapshots and boolean return type', () => {
    const dts = fs.readFileSync(path.join(REPO_ROOT, 'packages', 'cli', 'index.d.ts'), 'utf8');
    const match = /primeCompiledCache\s*\(([\s\S]*?)\)\s*:\s*([^;\n]+);/.exec(dts);
    assert.ok(match, 'Expected primeCompiledCache declaration in packages/cli/index.d.ts');
    assert.ok(match[1].includes('depSnapshots?:'), `Expected optional depSnapshots in primeCompiledCache, got:\n${match[0]}`);
    assert.equal(match[2].trim(), 'boolean', `Expected primeCompiledCache to return boolean, got: ${match[2]}`);
  });

  it('L-8: .azure-pipelines/nulweld-deploy.yml allocates NPMRC_FILE via mktemp under umask 077 with EXIT trap before writing NPM_TOKEN', () => {
    const yml = fs.readFileSync(path.join(REPO_ROOT, '.azure-pipelines', 'nulweld-deploy.yml'), 'utf8');
    const mktempIdx = yml.indexOf('NPMRC_FILE="$(mktemp "${AGENT_TEMP_DIR}/nulweld-publish.XXXXXX.npmrc")"');
    const umaskIdx = yml.lastIndexOf('umask 077', mktempIdx === -1 ? yml.length : mktempIdx);
    const trapIdx = yml.indexOf('trap cleanup EXIT', mktempIdx === -1 ? 0 : mktempIdx);
    const writeIdx = yml.indexOf('> "$NPMRC_FILE"');
    assert.notEqual(mktempIdx, -1, 'Expected mktemp allocation for NPMRC_FILE');
    assert.notEqual(umaskIdx, -1, 'Expected umask 077 before mktemp');
    assert.ok(umaskIdx < mktempIdx, 'umask 077 must precede mktemp allocation');
    assert.notEqual(trapIdx, -1, 'Expected trap cleanup EXIT after mktemp');
    assert.ok(mktempIdx < trapIdx && trapIdx < writeIdx, 'Order must be umask 077 -> mktemp -> trap cleanup EXIT -> write NPM_TOKEN');
  });
});
