import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  auditProject,
  buildConsumerAiFiles,
  buildResourceFiles,
  createNulweldMcpHandler,
  generateProject,
  initConsumerAi,
  initProject,
  normalizeAiTargets,
  startMcpServer,
  VALID_AI_TARGETS,
  VALID_GENERATORS,
} from '../../packages/cli/nulweld.mjs';
import { generateLlmsTxt } from '../../scripts/generate-llms-txt.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '../..');
const CLI_ENTRY = path.join(REPO_ROOT, 'packages', 'cli', 'nulweld.mjs');

const tempDirs = [];
function makeTempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

after(() => {
  for (const dir of tempDirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {}
  }
});

describe('Consumer AI Agent Kit (`initProject` & `nulweld ai`)', () => {
  it('scaffolds multi-agent AGENTS.md, .agents/, CLAUDE.md, .cursor/, .github/copilot-instructions.md, .vscode/mcp.json, and .mcp.json by default with 0 audit violations', async () => {
    const ws = makeTempDir('ai-init-');
    const dir = path.join(ws, 'orders-app');

    const res = await initProject({ dir, preset: 'fullstack', render: 'ssr', silent: true });
    assert.ok(res.files.includes('AGENTS.md'));
    assert.ok(res.files.includes('.mcp.json'));
    assert.ok(res.files.includes('.agents/rules/nulweld-frontend.md'));
    assert.ok(res.files.includes('.agents/rules/nulweld-backend.md'));
    assert.ok(res.files.includes('.agents/rules/nulweld-workspace.md'));
    assert.ok(res.files.includes('.agents/agents/app-reviewer.md'));
    assert.ok(res.files.includes('.agents/skills/nulweld-new-feature/SKILL.md'));
    assert.ok(res.files.includes('.agents/skills/nulweld-db-migration/SKILL.md'));
    assert.ok(res.files.includes('.agents/skills/nulweld-ui-page/SKILL.md'));
    assert.ok(res.files.includes('.agents/skills/nulweld-debug/SKILL.md'));
    assert.ok(res.files.includes('CLAUDE.md'));
    assert.ok(res.files.includes('.cursor/rules/nulweld.mdc'));
    assert.ok(res.files.includes('.cursor/mcp.json'));
    assert.ok(res.files.includes('.github/copilot-instructions.md'));
    assert.ok(res.files.includes('.vscode/mcp.json'));

    const agentsMd = fs.readFileSync(path.join(dir, 'AGENTS.md'), 'utf8');
    assert.ok(agentsMd.includes('@Signal()'));
    assert.ok(agentsMd.includes('nulweld mcp'));
    assert.ok(agentsMd.includes('38 Nulweld Components'));
    assert.ok(agentsMd.includes('NcDrawer'));
    assert.ok(agentsMd.includes('orders-app-web'));
    assert.ok(agentsMd.includes('orders-app-api'));

    const claudeMd = fs.readFileSync(path.join(dir, 'CLAUDE.md'), 'utf8');
    assert.ok(claudeMd.startsWith('@AGENTS.md'));

    const cursorMdc = fs.readFileSync(path.join(dir, '.cursor/rules/nulweld.mdc'), 'utf8');
    assert.match(cursorMdc, /alwaysApply:\s*true/);
    assert.ok(cursorMdc.includes('NcDrawer'));

    const copilotMd = fs.readFileSync(path.join(dir, '.github/copilot-instructions.md'), 'utf8');
    assert.ok(copilotMd.includes('NcDrawer'));
    assert.ok(copilotMd.includes('@Signal()'));

    const mcpJson = JSON.parse(fs.readFileSync(path.join(dir, '.mcp.json'), 'utf8'));
    assert.deepEqual(mcpJson.mcpServers.nulweld, { command: 'nulweld', args: ['mcp'] });

    const cursorMcp = JSON.parse(fs.readFileSync(path.join(dir, '.cursor/mcp.json'), 'utf8'));
    assert.deepEqual(cursorMcp.mcpServers.nulweld, { command: 'nulweld', args: ['mcp'] });

    const vscodeMcp = JSON.parse(fs.readFileSync(path.join(dir, '.vscode/mcp.json'), 'utf8'));
    assert.deepEqual(vscodeMcp.servers.nulweld, { type: 'stdio', command: 'nulweld', args: ['mcp'] });

    const audit = auditProject({ dir, silent: true });
    assert.equal(audit.ok, true, `Expected 0 audit violations, got: ${JSON.stringify(audit.violations)}`);
  });

  it('supports selective `--agents` filtering (aliases, standalone CLAUDE.md, and invalid-target rejection)', async () => {
    assert.deepEqual([...VALID_AI_TARGETS], ['universal', 'claude', 'cursor', 'copilot']);
    assert.deepEqual(normalizeAiTargets('claude-code,vscode'), ['claude', 'copilot']);
    assert.deepEqual(normalizeAiTargets(['antigravity', 'codex']), ['universal']);
    assert.throws(() => normalizeAiTargets('unknown-agent'), /Unknown AI agent target/i);
    assert.throws(() => normalizeAiTargets(true), /Invalid --agents value/i);
    assert.throws(() => normalizeAiTargets(' , '), /Empty --agents value/i);

    // Claude-only generates self-contained CLAUDE.md (no broken @AGENTS.md import) + .mcp.json only
    const claudeOnly = buildConsumerAiFiles({ pkgName: 'solo-claude', agents: 'claude', includeMcp: true });
    assert.deepEqual(Object.keys(claudeOnly).sort(), ['.mcp.json', 'CLAUDE.md']);
    assert.equal(claudeOnly['CLAUDE.md'].includes('@AGENTS.md'), false);
    assert.ok(claudeOnly['CLAUDE.md'].includes('Anti-Hallucination API Map'));

    // CLI `--agents cursor,copilot` emits only Cursor & Copilot adapters
    const ws = makeTempDir('ai-targets-');
    const dir = path.join(ws, 'targeted');
    await initProject({ dir, preset: 'frontend', ai: false, silent: true });

    const run = spawnSync(
      process.execPath,
      [CLI_ENTRY, 'ai', 'init', '--dir', dir, '--agents', 'cursor,copilot', '--json'],
      { encoding: 'utf8' },
    );
    assert.equal(run.status, 0, run.stderr);
    const parsed = JSON.parse(run.stdout);
    assert.deepEqual(parsed.agents, ['cursor', 'copilot']);
    assert.deepEqual(parsed.written, [
      '.cursor/mcp.json',
      '.cursor/rules/nulweld.mdc',
      '.github/copilot-instructions.md',
      '.vscode/mcp.json',
    ]);
    assert.equal(fs.existsSync(path.join(dir, 'AGENTS.md')), false);
    assert.equal(fs.existsSync(path.join(dir, 'CLAUDE.md')), false);

    // Invalid `--agents` via CLI fails non-zero
    const badRun = spawnSync(
      process.execPath,
      [CLI_ENTRY, 'ai', 'init', '--dir', dir, '--agents', 'bogus'],
      { encoding: 'utf8' },
    );
    assert.notEqual(badRun.status, 0);
  });

  it('supports --no-ai opt-out, --strict-zero-dep hook, and non-destructive `nulweld ai init` vs `nulweld ai sync`', async () => {
    const ws = makeTempDir('ai-sync-');
    const dir = path.join(ws, 'clean-ws');

    await initProject({ dir, preset: 'frontend', ai: false, silent: true });
    assert.equal(fs.existsSync(path.join(dir, 'AGENTS.md')), false);
    assert.equal(fs.existsSync(path.join(dir, '.agents')), false);

    // Initialize AI kit on existing workspace via CLI --json
    const initRun = spawnSync(
      process.execPath,
      [CLI_ENTRY, 'ai', 'init', '--dir', dir, '--strict-zero-dep', '--json'],
      { encoding: 'utf8' },
    );
    assert.equal(initRun.status, 0, initRun.stderr);
    const parsedInit = JSON.parse(initRun.stdout);
    assert.ok(parsedInit.written.includes('AGENTS.md'));
    assert.ok(parsedInit.written.includes('.agents/hooks.json'));
    assert.ok(parsedInit.written.includes('.agents/hooks/guard-zero-deps.mjs'));
    assert.equal(parsedInit.skipped.length, 0);

    // Audit still passes even with .agents/hooks/guard-zero-deps.mjs
    const audit = auditProject({ dir, silent: true });
    assert.equal(audit.ok, true, JSON.stringify(audit.violations));

    // Customize AGENTS.md and confirm `ai init` preserves it while `ai sync` overwrites it
    fs.writeFileSync(path.join(dir, 'AGENTS.md'), '# Custom Team Guide\n', 'utf8');
    const nonDestructive = initConsumerAi({ dir, force: false, silent: true });
    assert.ok(nonDestructive.skipped.includes('AGENTS.md'));
    assert.equal(fs.readFileSync(path.join(dir, 'AGENTS.md'), 'utf8'), '# Custom Team Guide\n');

    const synced = initConsumerAi({ dir, force: true, silent: true });
    assert.ok(synced.written.includes('AGENTS.md'));
    assert.ok(fs.readFileSync(path.join(dir, 'AGENTS.md'), 'utf8').includes('Anti-Hallucination Cheat Sheet'));

    // Verify helper exports pure map
    const map = buildConsumerAiFiles({ pkgName: 'sample', includeMcp: false });
    assert.equal(map['.mcp.json'], undefined);
    assert.ok(typeof map['AGENTS.md'] === 'string');
  });
});

describe('Agent-Native `--json` CLI Output & Anti-Hallucination Hints', () => {
  it('emits structured JSON for `nulweld audit --json` and `nulweld lint --json` with actionable hints', async () => {
    const ws = makeTempDir('json-cli-');
    const dir = path.join(ws, 'hints-app');
    await initProject({ dir, preset: 'frontend', silent: true });

    const okAudit = spawnSync(process.execPath, [CLI_ENTRY, 'audit', dir, '--json'], {
      cwd: dir,
      encoding: 'utf8',
    });
    assert.equal(okAudit.status, 0, okAudit.stderr);
    const okJson = JSON.parse(okAudit.stdout);
    assert.equal(okJson.ok, true);
    assert.equal(okJson.violationCount, 0);

    const okLint = spawnSync(process.execPath, [CLI_ENTRY, 'lint', '--json'], {
      cwd: dir,
      encoding: 'utf8',
    });
    assert.equal(okLint.status, 0, okLint.stderr);
    const lintJson = JSON.parse(okLint.stdout);
    assert.equal(lintJson.ok, true);
    assert.ok(lintJson.projectsChecked.includes('hints-app'));

    // Introduce classic LLM hallucinations (react, zod, typeorm) and verify hints
    fs.writeFileSync(
      path.join(dir, 'apps', 'hints-app', 'hallucinated.ts'),
      "import { useState } from 'react';\nimport { z } from 'zod';\nimport { Entity } from 'typeorm';\nexport { useState, z, Entity };\n",
      'utf8',
    );
    const badAudit = spawnSync(process.execPath, [CLI_ENTRY, 'audit', dir, '--json'], {
      cwd: dir,
      encoding: 'utf8',
    });
    assert.equal(badAudit.status, 1);
    const badJson = JSON.parse(badAudit.stdout);
    assert.equal(badJson.ok, false);
    const bySpec = new Map(badJson.violations.map((v) => [v.specifier, v]));
    assert.match(bySpec.get('react')?.hint || '', /@nulweld\/web/i);
    assert.match(bySpec.get('zod')?.hint || '', /@nulweld\/schema/i);
    assert.match(bySpec.get('typeorm')?.hint || '', /@nulweld\/orm/i);
  });
});

describe('Full-Stack Vertical-Slice Generator (`nulweld g resource`)', () => {
  it('supports dry-run, colocated & shared-lib DTO generation, passes audit, and executes generated CRUD tests', async () => {
    assert.ok(VALID_GENERATORS.includes('resource'));
    assert.equal(typeof buildResourceFiles, 'function');

    const ws = makeTempDir('gen-resource-');
    const dir = path.join(ws, 'billing');
    await initProject({ dir, preset: 'fullstack', silent: true });

    // 1. Dry-run returns planned files without writing anything
    const dry = await generateProject({
      generator: 'resource',
      name: 'invoice',
      project: 'billing-api',
      shared: 'billing-shared',
      dir,
      dryRun: true,
      silent: true,
    });
    assert.equal(dry.dryRun, true);
    assert.ok(dry.files.includes('libs/billing-shared/invoice.dto.ts'));
    assert.ok(dry.files.includes('apps/billing-api/invoice/invoice.entity.ts'));
    assert.ok(dry.files.includes('apps/billing-api/invoice/invoice.controller.ts'));
    assert.ok(dry.files.includes('apps/billing-api/invoice/invoice.test.ts'));
    assert.equal(fs.existsSync(path.join(dir, 'apps/billing-api/invoice')), false);

    // 2. Real generation with shared lib via CLI `--json`
    const run = spawnSync(
      process.execPath,
      [CLI_ENTRY, 'g', 'resource', 'invoice', '--project', 'billing-api', '--shared', 'billing-shared', '--dir', dir, '--json'],
      { encoding: 'utf8' },
    );
    assert.equal(run.status, 0, run.stderr);
    const generated = JSON.parse(run.stdout);
    assert.equal(generated.generator, 'resource');
    assert.equal(fs.existsSync(path.join(dir, 'libs/billing-shared/invoice.dto.ts')), true);
    assert.equal(fs.existsSync(path.join(dir, 'apps/billing-api/invoice/invoice.module.ts')), true);

    // 3. Audit passes with 0 violations
    const audit = auditProject({ dir, silent: true });
    assert.equal(audit.ok, true, JSON.stringify(audit.violations));

    // 4. Generated resource test passes end-to-end against real SQLite + @nulweld/server!
    const registerUrl = new URL('../../packages/server/register.mjs', import.meta.url).href;
    const testRun = spawnSync(
      process.execPath,
      ['--import', registerUrl, '--test', path.join(dir, 'apps/billing-api/invoice/invoice.test.ts')],
      { cwd: dir, encoding: 'utf8' },
    );
    assert.equal(testRun.status, 0, `Generated resource test failed:\n${testRun.stdout}\n${testRun.stderr}`);
  });
});

describe('Built-in Zero-Dep MCP Server (`nulweld mcp`)', () => {
  it('handles initialize, resources, docs, UI tokens, workspace graph, audit, generate safety, and loopback DevTools introspection', async () => {
    const handler = createNulweldMcpHandler({ cwd: REPO_ROOT, allowWrite: false });

    const init = await handler.handleMessage({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-03-26' },
    });
    assert.equal(init.result.protocolVersion, '2025-03-26');
    assert.equal(init.result.serverInfo.name, 'nulweld-mcp');

    const toolsList = await handler.handleMessage({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
    const toolNames = toolsList.result.tools.map((t) => t.name);
    for (const expected of [
      'nulweld_workspace_graph',
      'nulweld_docs',
      'nulweld_ui_tokens',
      'nulweld_audit',
      'nulweld_db_status',
      'nulweld_live_introspect',
      'nulweld_generate',
    ]) {
      assert.ok(toolNames.includes(expected), `Missing MCP tool ${expected}`);
    }

    // Docs lookup (offline, version-locked)
    const docsRes = await handler.handleMessage({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'nulweld_docs', arguments: { topic: 'web', query: '@Signal' } },
    });
    const docsJson = JSON.parse(docsRes.result.content[0].text);
    assert.equal(docsJson.ok, true);
    assert.ok(docsJson.content.includes('@Signal'));

    // UI components (Rc* + Nc*) + Fluent CSS tokens lookup
    const uiRes = await handler.handleMessage({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'nulweld_ui_tokens', arguments: { query: 'primary', limit: 25 } },
    });
    const uiJson = JSON.parse(uiRes.result.content[0].text);
    assert.ok(uiJson.totals.components >= 38, `Expected >=38 UI components (Rc* + Nc*), got ${uiJson.totals.components}`);
    assert.ok(uiJson.totals.tokens >= 500, `Expected >=500 Fluent tokens, got ${uiJson.totals.tokens}`);
    assert.ok(uiJson.tokens.length > 0);

    // Verify Nulweld-native Nc* components and generic NcTable props are discoverable via MCP
    const ncRes = await handler.handleMessage({
      jsonrpc: '2.0',
      id: 401,
      method: 'tools/call',
      params: { name: 'nulweld_ui_tokens', arguments: { kind: 'components', query: 'Nc', limit: 50 } },
    });
    const ncJson = JSON.parse(ncRes.result.content[0].text);
    const ncNames = new Set(ncJson.components.map((c) => c.name));
    for (const expectedNc of [
      'NcDrawer',
      'NcBreadcrumb',
      'NcPopover',
      'NcSkeleton',
      'NcAvatar',
      'NcAvatarGroup',
      'NcStepper',
      'NcDivider',
      'NcEmptyState',
    ]) {
      assert.ok(ncNames.has(expectedNc), `Missing ${expectedNc} from nulweld_ui_tokens`);
    }
    const drawerEntry = ncJson.components.find((c) => c.name === 'NcDrawer');
    assert.ok(drawerEntry.props.includes('placement'), 'Expected NcDrawer props to include placement');

    // Workspace graph
    const graphRes = await handler.handleMessage({
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: { name: 'nulweld_workspace_graph', arguments: {} },
    });
    const graphJson = JSON.parse(graphRes.result.content[0].text);
    assert.equal(graphJson.isWorkspace, true);
    assert.ok(graphJson.projects.some((p) => p.name === 'erp-api'));

    // Audit escaping dir blocked
    const badAuditRes = await handler.handleMessage({
      jsonrpc: '2.0',
      id: 6,
      method: 'tools/call',
      params: { name: 'nulweld_audit', arguments: { dir: '../../outside' } },
    });
    assert.equal(badAuditRes.result.isError, true);

    // Generate blocks `apply: true` in read-only mode
    const genBlocked = await handler.handleMessage({
      jsonrpc: '2.0',
      id: 7,
      method: 'tools/call',
      params: { name: 'nulweld_generate', arguments: { generator: 'lib', name: 'x', apply: true } },
    });
    assert.equal(genBlocked.result.isError, true);
    assert.match(genBlocked.result.content[0].text, /--allow-write/);

    // Live introspect rejects non-loopback hosts (SSRF defense)
    const ssrfRes = await handler.handleMessage({
      jsonrpc: '2.0',
      id: 8,
      method: 'tools/call',
      params: { name: 'nulweld_live_introspect', arguments: { url: 'http://169.254.169.254' } },
    });
    assert.equal(ssrfRes.result.isError, true);
    assert.match(ssrfRes.result.content[0].text, /loopback/i);

    // Live introspect succeeds against local loopback DevTools mock server
    const mockSrv = http.createServer((req, res) => {
      if (req.url === '/__devtools/api/manifest.json') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ meta: { title: 'Test API' }, routes: [{ method: 'GET', path: '/api/ping' }], orm: {}, di: {} }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise((resolve) => mockSrv.listen(0, '127.0.0.1', resolve));
    try {
      const addr = mockSrv.address();
      const liveRes = await handler.handleMessage({
        jsonrpc: '2.0',
        id: 9,
        method: 'tools/call',
        params: {
          name: 'nulweld_live_introspect',
          arguments: { url: `http://127.0.0.1:${addr.port}`, section: 'routes' },
        },
      });
      assert.notEqual(liveRes.result.isError, true);
      const liveJson = JSON.parse(liveRes.result.content[0].text);
      assert.equal(liveJson.section, 'routes');
      assert.equal(liveJson.data[0].path, '/api/ping');
    } finally {
      await new Promise((resolve) => mockSrv.close(resolve));
    }

    // MCP resources/list and resources/read
    const resList = await handler.handleMessage({ jsonrpc: '2.0', id: 10, method: 'resources/list' });
    assert.ok(resList.result.resources.some((r) => r.uri === 'nulweld://docs/orm'));
    const resRead = await handler.handleMessage({
      jsonrpc: '2.0',
      id: 11,
      method: 'resources/read',
      params: { uri: 'nulweld://docs/orm' },
    });
    assert.ok(resRead.result.contents[0].text.includes('@nulweld/orm'));
  });

  it('supports both newline-delimited JSON-RPC and Content-Length framed stdio streams', async () => {
    // 1. Newline-delimited JSON
    const in1 = new PassThrough();
    const out1 = new PassThrough();
    const chunks1 = [];
    out1.on('data', (c) => chunks1.push(c.toString('utf8')));
    const s1 = startMcpServer({ cwd: REPO_ROOT, input: in1, output: out1 });
    in1.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }) + '\n');
    await new Promise((r) => setTimeout(r, 40));
    s1.close();
    const resp1 = JSON.parse(chunks1.join('').trim());
    assert.equal(resp1.id, 1);
    assert.deepEqual(resp1.result, {});

    // 2. Content-Length framed JSON
    const in2 = new PassThrough();
    const out2 = new PassThrough();
    const chunks2 = [];
    out2.on('data', (c) => chunks2.push(c.toString('utf8')));
    const s2 = startMcpServer({ cwd: REPO_ROOT, input: in2, output: out2 });
    const body = JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping' });
    in2.write(`Content-Length: ${Buffer.byteLength(body, 'utf8')}\r\n\r\n${body}`);
    await new Promise((r) => setTimeout(r, 40));
    s2.close();
    const raw2 = chunks2.join('');
    assert.match(raw2, /^Content-Length: \d+\r\n\r\n/);
    const resp2 = JSON.parse(raw2.split('\r\n\r\n')[1]);
    assert.equal(resp2.id, 2);
    assert.deepEqual(resp2.result, {});
  });
});

describe('`llms.txt` Generator & Official Antigravity Plugin (`plugins/nulweld/`)', () => {
  it('generates llms.txt and llms-full.txt cleanly into a temp dir and apps/demo/', () => {
    const outDir = makeTempDir('llms-txt-');
    const res = generateLlmsTxt({ rootDir: REPO_ROOT, outDir, silent: true });
    assert.ok(res.llmsBytes > 1000);
    assert.ok(res.llmsFullBytes > 50000);
    const llms = fs.readFileSync(res.llmsPath, 'utf8');
    assert.ok(llms.includes('nulweld mcp'));
    assert.ok(llms.includes('@nulweld/web'));
    assert.equal(fs.existsSync(path.join(REPO_ROOT, 'apps', 'demo', 'llms.txt')), true);
    assert.equal(fs.existsSync(path.join(REPO_ROOT, 'apps', 'demo', 'llms-full.txt')), true);
  });

  it('ships a valid multi-agent plugin bundle in plugins/nulweld/ (Antigravity + Claude Code + universal skills)', () => {
    const pluginRoot = path.join(REPO_ROOT, 'plugins', 'nulweld');
    const manifest = JSON.parse(fs.readFileSync(path.join(pluginRoot, 'plugin.json'), 'utf8'));
    const allowedKeys = new Set([
      'name',
      'displayName',
      'version',
      'description',
      'logo',
      'suggestedPrompts',
      'author',
      'homepage',
      'repository',
      'disabled',
    ]);
    for (const k of Object.keys(manifest)) {
      assert.ok(allowedKeys.has(k), `Unknown top-level field "${k}" in plugins/nulweld/plugin.json`);
    }
    assert.equal(manifest.name, 'nulweld');
    assert.ok(Array.isArray(manifest.suggestedPrompts) && manifest.suggestedPrompts.length === 3);
    assert.equal(fs.existsSync(path.join(pluginRoot, manifest.logo)), true);

    const mcp = JSON.parse(fs.readFileSync(path.join(pluginRoot, 'mcp_config.json'), 'utf8'));
    assert.deepEqual(mcp.mcpServers['nulweld-mcp'], { command: 'nulweld', args: ['mcp'] });

    // Claude Code plugin manifest + standard root .mcp.json sharing skills/ and agents/
    const claudeManifest = JSON.parse(
      fs.readFileSync(path.join(pluginRoot, '.claude-plugin', 'plugin.json'), 'utf8'),
    );
    assert.equal(claudeManifest.name, 'nulweld');
    assert.equal(typeof claudeManifest.version, 'string');
    assert.equal(typeof claudeManifest.description, 'string');

    const rootMcp = JSON.parse(fs.readFileSync(path.join(pluginRoot, '.mcp.json'), 'utf8'));
    assert.deepEqual(rootMcp.mcpServers.nulweld, { command: 'nulweld', args: ['mcp'] });

    const rulesText = fs.readFileSync(path.join(pluginRoot, 'rules', 'AGENTS.md'), 'utf8');
    assert.equal(rulesText.startsWith('---'), false, 'Plugin rules/AGENTS.md must be plain markdown without frontmatter');
    assert.ok(rulesText.includes('38'));
    assert.ok(rulesText.includes('NcDrawer'));

    for (const skillName of [
      'nulweld-new-feature',
      'nulweld-db-migration',
      'nulweld-ui-page',
      'nulweld-debug',
      'nulweld-upgrade',
    ]) {
      const skillPath = path.join(pluginRoot, 'skills', skillName, 'SKILL.md');
      assert.equal(fs.existsSync(skillPath), true, `Missing skill ${skillName}`);
      const content = fs.readFileSync(skillPath, 'utf8');
      assert.match(content, new RegExp(`^---\\r?\\nname:\\s*${skillName}\\b`));
    }
  });
});

describe('Security & Edge-Case Regressions (Consumer Agent Tooling)', () => {
  it('C-1/M-2/M-4: blocks backslash/hash/query/percent SSRF in nulweld_live_introspect, rejects __proto__ DOC_TOPICS, and enforces strict boolean apply', async () => {
    const handler = createNulweldMcpHandler({ cwd: REPO_ROOT, allowWrite: true });

    for (const badPath of [
      '\\169.254.169.254/latest/meta-data/#',
      '/api/admin/secrets?dump=1#',
      '/%2e%2e/api/users',
      '/../admin',
    ]) {
      const res = await handler.handleMessage({
        jsonrpc: '2.0',
        id: 101,
        method: 'tools/call',
        params: { name: 'nulweld_live_introspect', arguments: { url: 'http://127.0.0.1:3000', path: badPath } },
      });
      assert.equal(res.result.isError, true, `Expected path "${badPath}" to be rejected`);
    }

    // Reject CRLF in bearerToken
    const crlfRes = await handler.handleMessage({
      jsonrpc: '2.0',
      id: 102,
      method: 'tools/call',
      params: { name: 'nulweld_live_introspect', arguments: { url: 'http://127.0.0.1:3000', bearerToken: 'abc\r\nX-Injected: 1' } },
    });
    assert.equal(crlfRes.result.isError, true);

    // Reject __proto__ / constructor in nulweld_docs
    for (const badTopic of ['__proto__', 'constructor', 'toString']) {
      const docRes = await handler.handleMessage({
        jsonrpc: '2.0',
        id: 103,
        method: 'tools/call',
        params: { name: 'nulweld_docs', arguments: { topic: badTopic } },
      });
      assert.equal(docRes.result.isError, true, `Expected topic "${badTopic}" to be rejected`);
    }

    // String "false" for apply must stay dry-run (not coerce to true!)
    const ws = makeTempDir('mcp-apply-');
    const dir = path.join(ws, 'strict-apply');
    await initProject({ dir, preset: 'frontend', silent: true });
    const h2 = createNulweldMcpHandler({ cwd: dir, allowWrite: true });
    const dryRes = await h2.handleMessage({
      jsonrpc: '2.0',
      id: 104,
      method: 'tools/call',
      params: { name: 'nulweld_generate', arguments: { generator: 'lib', name: 'utils', apply: 'false' } },
    });
    const parsed = JSON.parse(dryRes.result.content[0].text);
    assert.equal(parsed.dryRun, true);
    assert.equal(fs.existsSync(path.join(dir, 'libs', 'utils')), false);
  });

  it('H-1/H-3/M-1: prevents CLI_REPO_ROOT fallback escape outside workspaces, serializes graph dependencies as arrays, and handles Content-Type before Content-Length', async () => {
    const emptyDir = makeTempDir('outside-ws-');

    const hOutside = createNulweldMcpHandler({ cwd: emptyDir, allowWrite: false });
    const gOut = await hOutside.handleMessage({
      jsonrpc: '2.0',
      id: 201,
      method: 'tools/call',
      params: { name: 'nulweld_workspace_graph', arguments: {} },
    });
    const gOutJson = JSON.parse(gOut.result.content[0].text);
    assert.equal(gOutJson.isWorkspace, false);
    assert.equal(gOutJson.projects.length, 0);

    await assert.rejects(
      () => generateProject({ generator: 'resource', name: 'orders', dir: emptyDir, dryRun: true, silent: true }),
      /No nulweld\.json workspace root found/i,
    );

    const aiRes = initConsumerAi({ dir: emptyDir, silent: true });
    assert.equal(path.resolve(aiRes.rootDir), path.resolve(emptyDir));
    assert.equal(fs.existsSync(path.join(emptyDir, 'AGENTS.md')), true);

    // Graph dependencies serialize as sorted arrays (not {})
    const hRepo = createNulweldMcpHandler({ cwd: REPO_ROOT });
    const gRepo = await hRepo.handleMessage({
      jsonrpc: '2.0',
      id: 202,
      method: 'tools/call',
      params: { name: 'nulweld_workspace_graph', arguments: {} },
    });
    const gRepoJson = JSON.parse(gRepo.result.content[0].text);
    assert.ok(Array.isArray(gRepoJson.dependencies['erp-web']), 'Expected dependencies["erp-web"] to be an array');
    assert.ok(gRepoJson.dependencies['erp-web'].includes('erp-shared'));

    // Content-Type header preceding Content-Length header
    const inp = new PassThrough();
    const out = new PassThrough();
    const chunks = [];
    out.on('data', (c) => chunks.push(c.toString('utf8')));
    const srv = startMcpServer({ cwd: REPO_ROOT, input: inp, output: out });
    const body = JSON.stringify({ jsonrpc: '2.0', id: 203, method: 'ping' });
    inp.write(`Content-Type: application/vscode-jsonrpc; charset=utf-8\r\nContent-Length: ${Buffer.byteLength(body, 'utf8')}\r\n\r\n${body}`);
    await new Promise((r) => setTimeout(r, 40));
    srv.close();
    const raw = chunks.join('');
    assert.match(raw, /^Content-Length: \d+\r\n\r\n/);
    const resp = JSON.parse(raw.split('\r\n\r\n')[1]);
    assert.equal(resp.id, 203);
    assert.deepEqual(resp.result, {});
  });

  it('H-2/M-3/M-4: audits external workspace cleanly via --json, rejects digit-prefixed/library/overwrite resource targets, and honors --ai=false', async () => {
    const ws = makeTempDir('audit-ext-');
    const dir = path.join(ws, 'ext-fs');
    await initProject({ dir, preset: 'fullstack', silent: true });

    // Audit external dir from REPO_ROOT cwd -> must load target dir's workspace, not REPO_ROOT
    const extAudit = spawnSync(process.execPath, [CLI_ENTRY, 'audit', dir, '--json'], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
    });
    assert.equal(extAudit.status, 0, extAudit.stdout + extAudit.stderr);
    const extJson = JSON.parse(extAudit.stdout);
    assert.equal(extJson.ok, true);
    assert.equal(extJson.violationCount, 0);

    // Malformed nulweld.json in cwd still emits structured JSON under `audit --json`
    const brokenDir = path.join(ws, 'broken-ws');
    fs.mkdirSync(brokenDir, { recursive: true });
    fs.writeFileSync(path.join(brokenDir, 'nulweld.json'), '{bad json', 'utf8');
    const brokenAudit = spawnSync(process.execPath, [CLI_ENTRY, 'audit', '--json'], {
      cwd: brokenDir,
      encoding: 'utf8',
    });
    assert.equal(brokenAudit.status, 1);
    const brokenJson = JSON.parse(brokenAudit.stdout);
    assert.equal(brokenJson.ok, false);
    assert.ok(brokenJson.violations.some((v) => v.type === 'invalid_manifest'));

    // Resource generator rejects digit-prefixed names, non-app targets, and existing shared DTO without --force
    await assert.rejects(
      () => generateProject({ generator: 'resource', name: '2fa-tokens', project: 'ext-fs-api', dir, silent: true }),
      /must start with an ASCII letter/i,
    );
    await assert.rejects(
      () => generateProject({ generator: 'resource', name: 'orders', project: 'server', dir: REPO_ROOT, dryRun: true, silent: true }),
      /require a runtime:node backend application/i,
    );
    fs.writeFileSync(path.join(dir, 'libs', 'ext-fs-shared', 'orders.dto.ts'), '// keep me\n', 'utf8');
    await assert.rejects(
      () => generateProject({ generator: 'resource', name: 'orders', project: 'ext-fs-api', shared: 'ext-fs-shared', dir, silent: true }),
      /already exists.*--force/i,
    );
    assert.equal(fs.readFileSync(path.join(dir, 'libs', 'ext-fs-shared', 'orders.dto.ts'), 'utf8'), '// keep me\n');

    // --ai=false must suppress AGENTS.md / .agents/
    const noAiDir = path.join(ws, 'no-ai-eq');
    const noAiRun = spawnSync(
      process.execPath,
      [CLI_ENTRY, 'init', noAiDir, '--preset', 'frontend', '--ai=false', '--yes'],
      { encoding: 'utf8' },
    );
    assert.equal(noAiRun.status, 0, noAiRun.stderr);
    assert.equal(fs.existsSync(path.join(noAiDir, 'AGENTS.md')), false);
    assert.equal(fs.existsSync(path.join(noAiDir, '.agents')), false);
  });

  it('H-1: merges shared MCP configs non-destructively, stays idempotent, preserves sibling servers/inputs, refuses malformed JSON, strips __proto__, and reports accurate MCP summary', async () => {
    const ws = makeTempDir('ai-mcp-merge-');
    const dir = path.join(ws, 'merge-ws');
    await initProject({ dir, preset: 'frontend', ai: false, silent: true });

    // Pre-populate .mcp.json, .cursor/mcp.json, .vscode/mcp.json with unrelated user servers & inputs
    fs.writeFileSync(
      path.join(dir, '.mcp.json'),
      JSON.stringify(
        {
          mcpServers: {
            postgres: { command: 'npx', args: ['-y', '@modelcontextprotocol/server-postgres'] },
          },
        },
        null,
        2,
      ) + '\n',
      'utf8',
    );
    fs.mkdirSync(path.join(dir, '.cursor'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, '.cursor', 'mcp.json'),
      JSON.stringify(
        {
          mcpServers: {
            github: { command: 'gh', args: ['mcp'] },
          },
        },
        null,
        2,
      ) + '\n',
      'utf8',
    );
    fs.mkdirSync(path.join(dir, '.vscode'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, '.vscode', 'mcp.json'),
      JSON.stringify(
        {
          inputs: [{ id: 'apiKey', type: 'promptString', description: 'API key', password: true }],
          servers: {
            github: { type: 'stdio', command: 'gh', args: ['mcp'] },
          },
        },
        null,
        2,
      ) + '\n',
      'utf8',
    );

    // 1. `nulweld ai init` (non-silent) merges `nulweld` into all three while preserving user servers & inputs
    const initRun = spawnSync(process.execPath, [CLI_ENTRY, 'ai', 'init', '--dir', dir], { encoding: 'utf8' });
    assert.equal(initRun.status, 0, initRun.stderr);
    assert.match(initRun.stdout, /\.mcp\.json.*\.cursor\/mcp\.json.*\.vscode\/mcp\.json -> nulweld mcp/);

    const rootMcp = JSON.parse(fs.readFileSync(path.join(dir, '.mcp.json'), 'utf8'));
    assert.deepEqual(rootMcp.mcpServers.postgres, { command: 'npx', args: ['-y', '@modelcontextprotocol/server-postgres'] });
    assert.deepEqual(rootMcp.mcpServers.nulweld, { command: 'nulweld', args: ['mcp'] });

    const cursorMcp = JSON.parse(fs.readFileSync(path.join(dir, '.cursor', 'mcp.json'), 'utf8'));
    assert.deepEqual(cursorMcp.mcpServers.github, { command: 'gh', args: ['mcp'] });
    assert.deepEqual(cursorMcp.mcpServers.nulweld, { command: 'nulweld', args: ['mcp'] });

    const vscodeMcp = JSON.parse(fs.readFileSync(path.join(dir, '.vscode', 'mcp.json'), 'utf8'));
    assert.deepEqual(vscodeMcp.inputs, [{ id: 'apiKey', type: 'promptString', description: 'API key', password: true }]);
    assert.deepEqual(vscodeMcp.servers.github, { type: 'stdio', command: 'gh', args: ['mcp'] });
    assert.deepEqual(vscodeMcp.servers.nulweld, { type: 'stdio', command: 'nulweld', args: ['mcp'] });

    // 2. Re-running `nulweld ai init` is idempotent (skips unchanged MCP files)
    const idempotent = initConsumerAi({ dir, force: false, silent: true });
    assert.ok(idempotent.skipped.includes('.mcp.json'));
    assert.ok(idempotent.skipped.includes('.cursor/mcp.json'));
    assert.ok(idempotent.skipped.includes('.vscode/mcp.json'));
    assert.equal(idempotent.written.length, 0);

    // 3. Customize `nulweld` entry in .mcp.json: `ai init` preserves it; `ai sync` refreshes ONLY `nulweld` while preserving sibling servers & inputs
    rootMcp.mcpServers.nulweld = { command: 'nulweld', args: ['mcp', '--allow-write'] };
    fs.writeFileSync(path.join(dir, '.mcp.json'), JSON.stringify(rootMcp, null, 2) + '\n', 'utf8');

    const keepCustom = initConsumerAi({ dir, force: false, silent: true });
    assert.ok(keepCustom.skipped.includes('.mcp.json'));
    assert.deepEqual(
      JSON.parse(fs.readFileSync(path.join(dir, '.mcp.json'), 'utf8')).mcpServers.nulweld,
      { command: 'nulweld', args: ['mcp', '--allow-write'] },
    );

    const synced = initConsumerAi({ dir, force: true, silent: true });
    assert.ok(synced.written.includes('.mcp.json'));
    const syncedRoot = JSON.parse(fs.readFileSync(path.join(dir, '.mcp.json'), 'utf8'));
    assert.deepEqual(syncedRoot.mcpServers.postgres, { command: 'npx', args: ['-y', '@modelcontextprotocol/server-postgres'] });
    assert.deepEqual(syncedRoot.mcpServers.nulweld, { command: 'nulweld', args: ['mcp'] });
    // Sibling VS Code inputs & servers remain intact after `ai sync`
    const syncedVscode = JSON.parse(fs.readFileSync(path.join(dir, '.vscode', 'mcp.json'), 'utf8'));
    assert.deepEqual(syncedVscode.inputs, [{ id: 'apiKey', type: 'promptString', description: 'API key', password: true }]);
    assert.deepEqual(syncedVscode.servers.github, { type: 'stdio', command: 'gh', args: ['mcp'] });

    // 4. Summary card does NOT claim an unconfigured/disabled MCP entry (`nulweld: null` under force: false) is wired
    const unconfDir = path.join(ws, 'unconf-ws');
    await initProject({ dir: unconfDir, preset: 'frontend', ai: false, silent: true });
    fs.writeFileSync(
      path.join(unconfDir, '.mcp.json'),
      JSON.stringify({ mcpServers: { nulweld: null, github: { command: 'gh', args: ['mcp'] } } }, null, 2) + '\n',
      'utf8',
    );
    const unconfRun = spawnSync(
      process.execPath,
      [CLI_ENTRY, 'ai', 'init', '--dir', unconfDir, '--agents', 'claude'],
      { encoding: 'utf8' },
    );
    assert.equal(unconfRun.status, 0, unconfRun.stderr);
    assert.equal(unconfRun.stdout.includes('.mcp.json -> nulweld mcp'), false);
    assert.match(unconfRun.stdout, /none configured/i);

    // 5. Malformed JSON in .mcp.json or .vscode/mcp.json is NOT wiped under init OR sync
    const badRaw = '{ /* jsonc comment */ "mcpServers": { "postgres": { "command": "pg" }, }';
    fs.writeFileSync(path.join(dir, '.mcp.json'), badRaw, 'utf8');
    assert.throws(() => initConsumerAi({ dir, force: false, silent: true }), /Refusing to overwrite malformed JSON/i);
    assert.throws(() => initConsumerAi({ dir, force: true, silent: true }), /Refusing to overwrite malformed JSON/i);
    assert.equal(fs.readFileSync(path.join(dir, '.mcp.json'), 'utf8'), badRaw);

    // Restore .mcp.json and corrupt .vscode/mcp.json
    fs.writeFileSync(path.join(dir, '.mcp.json'), JSON.stringify({ mcpServers: {} }, null, 2) + '\n', 'utf8');
    const badVscode = '{"servers": [1, 2, 3]}';
    fs.writeFileSync(path.join(dir, '.vscode', 'mcp.json'), badVscode, 'utf8');
    assert.throws(() => initConsumerAi({ dir, force: true, silent: true }), /expected "servers" to be a JSON object/i);
    assert.equal(fs.readFileSync(path.join(dir, '.vscode', 'mcp.json'), 'utf8'), badVscode);

    // 6. Prototype pollution key `__proto__` in existing MCP JSON does not pollute Object.prototype
    const protoDir = path.join(ws, 'proto-ws');
    await initProject({ dir: protoDir, preset: 'frontend', ai: false, silent: true });
    fs.writeFileSync(
      path.join(protoDir, '.mcp.json'),
      '{"__proto__":{"polluted":true},"mcpServers":{"__proto__":{"polluted":true},"github":{"command":"gh","args":["mcp"]}}}\n',
      'utf8',
    );
    initConsumerAi({ dir: protoDir, agents: 'claude', force: false, silent: true });
    assert.equal(({}).polluted, undefined);
    const cleanedRaw = fs.readFileSync(path.join(protoDir, '.mcp.json'), 'utf8');
    assert.equal(cleanedRaw.includes('__proto__'), false);
    const cleaned = JSON.parse(cleanedRaw);
    assert.deepEqual(cleaned.mcpServers.github, { command: 'gh', args: ['mcp'] });
    assert.deepEqual(cleaned.mcpServers.nulweld, { command: 'nulweld', args: ['mcp'] });
  });

  it('M-1: nulweld_ui_tokens extracts balanced generic NcTable props and omits callback params from NcAutocomplete/NcTree', async () => {
    const handler = createNulweldMcpHandler({ cwd: REPO_ROOT });
    const res = await handler.callTool('nulweld_ui_tokens', { kind: 'components', limit: 200 });
    const data = JSON.parse(res.content[0].text);
    const byName = new Map(data.components.map((c) => [c.name, c.props]));

    const tableProps = byName.get('NcTable') || [];
    for (const p of ['columns', 'rows', 'rowKey', 'sortKey', 'sortDir', 'onSort', 'emptyText', 'onRowClick', 'children']) {
      assert.ok(tableProps.includes(p), `Expected NcTable.props to include "${p}", got: ${JSON.stringify(tableProps)}`);
    }

    const acProps = byName.get('NcAutocomplete') || [];
    assert.ok(acProps.includes('renderOption'));
    assert.ok(acProps.includes('readonly'));
    assert.equal(acProps.includes('option'), false, `NcAutocomplete leaked callback param "option": ${JSON.stringify(acProps)}`);
    assert.equal(acProps.includes('ctx'), false, `NcAutocomplete leaked callback param "ctx": ${JSON.stringify(acProps)}`);

    const treeProps = byName.get('NcTree') || [];
    assert.ok(treeProps.includes('nodes'));
    assert.ok(treeProps.includes('renderNode'));
    assert.ok(treeProps.includes('onToggle'));
    assert.equal(treeProps.includes('node'), false, `NcTree leaked callback param "node": ${JSON.stringify(treeProps)}`);
    assert.equal(treeProps.includes('ctx'), false, `NcTree leaked callback param "ctx": ${JSON.stringify(treeProps)}`);

    for (const nc of [
      'NcDrawer',
      'NcBreadcrumb',
      'NcPopover',
      'NcSkeleton',
      'NcAvatar',
      'NcAvatarGroup',
      'NcStepper',
      'NcDivider',
      'NcEmptyState',
    ]) {
      const props = byName.get(nc) || [];
      assert.ok(props.length > 0, `Expected ${nc} to have extracted props`);
    }
  });

  it('M-2: gates --strict-zero-dep hooks by agent target, wires Claude Code PreToolUse protocol cleanly, merges .claude/settings.json, and blocks command-parser bypasses', async () => {
    const ws = makeTempDir('ai-strict-hooks-');

    // 1. `--agents cursor --strict-zero-dep` must NOT leak .agents/hooks* or .claude/*
    const cursorDir = path.join(ws, 'cursor-only');
    await initProject({ dir: cursorDir, preset: 'frontend', ai: false, silent: true });
    const cursorRes = initConsumerAi({ dir: cursorDir, agents: 'cursor', strictZeroDep: true, silent: true });
    assert.equal(fs.existsSync(path.join(cursorDir, '.agents')), false);
    assert.equal(fs.existsSync(path.join(cursorDir, '.claude')), false);
    assert.equal(cursorRes.written.some((f) => f.includes('hooks')), false);

    // 2. `--agents claude --strict-zero-dep` emits .claude/settings.json + .claude/hooks/guard-zero-deps.mjs, NOT .agents/hooks*
    const claudeDir = path.join(ws, 'claude-only');
    await initProject({ dir: claudeDir, preset: 'frontend', ai: false, silent: true });
    fs.mkdirSync(path.join(claudeDir, '.claude'), { recursive: true });
    fs.writeFileSync(
      path.join(claudeDir, '.claude', 'settings.json'),
      JSON.stringify(
        {
          permissions: { allow: ['Bash(git status)'] },
          hooks: {
            PreToolUse: [
              {
                matcher: 'Edit',
                hooks: [{ type: 'command', command: 'node ./scripts/check.mjs' }],
              },
            ],
            PostToolUse: [
              {
                matcher: 'Write',
                hooks: [{ type: 'command', command: 'node ./scripts/fmt.mjs' }],
              },
            ],
          },
        },
        null,
        2,
      ) + '\n',
      'utf8',
    );

    const claudeRes = initConsumerAi({ dir: claudeDir, agents: 'claude', strictZeroDep: true, silent: true });
    assert.equal(fs.existsSync(path.join(claudeDir, '.agents')), false);
    assert.ok(claudeRes.written.includes('.claude/settings.json'));
    assert.ok(claudeRes.written.includes('.claude/hooks/guard-zero-deps.mjs'));

    const settings = JSON.parse(fs.readFileSync(path.join(claudeDir, '.claude', 'settings.json'), 'utf8'));
    assert.deepEqual(settings.permissions, { allow: ['Bash(git status)'] });
    assert.equal(settings.hooks.PostToolUse.length, 1);
    assert.equal(settings.hooks.PreToolUse.length, 2);
    assert.equal(settings.hooks.PreToolUse[0].matcher, 'Edit');
    assert.equal(settings.hooks.PreToolUse[1].matcher, 'Bash');
    assert.equal(settings.hooks.PreToolUse[1].hooks[0].command, 'node ./.claude/hooks/guard-zero-deps.mjs');

    // Re-running init/sync is idempotent and preserves sibling settings/hooks
    const claudeAgain = initConsumerAi({ dir: claudeDir, agents: 'claude', strictZeroDep: true, force: true, silent: true });
    assert.ok(claudeAgain.skipped.includes('.claude/settings.json'));

    // Audit passes with 0 violations on workspace containing .claude/settings.json + .claude/hooks/guard-zero-deps.mjs
    const audit = auditProject({ dir: claudeDir, silent: true });
    assert.equal(audit.ok, true, `Expected 0 audit violations, got: ${JSON.stringify(audit.violations)}`);

    // 3. Execute generated guard-zero-deps.mjs against Claude Code & Antigravity payloads and all bypasses
    const hookScript = path.join(claudeDir, '.claude', 'hooks', 'guard-zero-deps.mjs');
    const runHook = (payload) =>
      spawnSync(process.execPath, [hookScript], {
        input: JSON.stringify(payload),
        encoding: 'utf8',
      });

    const bypassCommands = [
      'npm install lodash',
      'NODE_ENV=dev npm install lodash',
      'env npm install lodash',
      'env -i FOO=bar npm install lodash',
      '"npm" install lodash',
      'npm "install" lodash',
      "'npm' install lodash",
      'npm --no-audit install lodash',
      'npm --prefix ./app install lodash',
      'npm -C ./app i lodash',
      '"npx" cowsay hi',
      'npm audit fix',
      'yarn',
      '& "npm" install lodash',
      'echo ok && pnpm add zod',
    ];

    for (const cmd of bypassCommands) {
      // Claude Code Bash PreToolUse payload -> must emit hookSpecificOutput deny with exit 0
      const cc = runHook({
        hook_event_name: 'PreToolUse',
        tool_name: 'Bash',
        tool_input: { command: cmd },
      });
      assert.equal(cc.status, 0, `Claude Code hook exited non-zero for "${cmd}": ${cc.stderr}`);
      const ccOut = JSON.parse(cc.stdout.trim());
      assert.equal(ccOut.hookSpecificOutput?.hookEventName, 'PreToolUse', `Missing hookEventName for "${cmd}"`);
      assert.equal(ccOut.hookSpecificOutput?.permissionDecision, 'deny', `Expected Claude Code deny for "${cmd}", got ${cc.stdout}`);
      assert.ok(ccOut.hookSpecificOutput?.permissionDecisionReason);

      // Antigravity run_command payload -> must emit decision: 'deny' with exit 0
      const ag = runHook({
        toolCall: { name: 'run_command', args: { CommandLine: cmd } },
      });
      assert.equal(ag.status, 0, `Antigravity hook exited non-zero for "${cmd}": ${ag.stderr}`);
      const agOut = JSON.parse(ag.stdout.trim());
      assert.equal(agOut.decision, 'deny', `Expected Antigravity deny for "${cmd}", got ${ag.stdout}`);
    }

    const safeCommands = [
      'echo "npm install lodash"',
      'git commit -m "avoid npm install"',
      'nulweld test',
      'npm test',
      'npm run audit',
      'npm audit --json',
      'yarn --version',
    ];

    for (const cmd of safeCommands) {
      const ccSafe = runHook({
        hook_event_name: 'PreToolUse',
        tool_name: 'Bash',
        tool_input: { command: cmd },
      });
      assert.equal(ccSafe.status, 0, ccSafe.stderr);
      assert.equal(ccSafe.stdout.trim(), '', `Expected silent allow for Claude Code safe command "${cmd}", got: ${ccSafe.stdout}`);

      const agSafe = runHook({
        toolCall: { name: 'run_command', args: { CommandLine: cmd } },
      });
      assert.equal(agSafe.status, 0, agSafe.stderr);
      const agSafeOut = JSON.parse(agSafe.stdout.trim());
      assert.equal(agSafeOut.decision, 'allow', `Expected Antigravity allow for safe command "${cmd}", got: ${agSafe.stdout}`);
    }
  });

  it('M-3/M-4/L-1: eliminates nonexistent NcDialog, validates dual-compatible read-only plugin agents, and respects --no-mcp', () => {
    const allFiles = buildConsumerAiFiles({ agents: 'all', includeMcp: true });
    const claudeFiles = buildConsumerAiFiles({ agents: 'claude', includeMcp: true });
    const pluginRules = fs.readFileSync(path.join(REPO_ROOT, 'plugins', 'nulweld', 'rules', 'AGENTS.md'), 'utf8');
    const pluginReadme = fs.readFileSync(path.join(REPO_ROOT, 'plugins', 'nulweld', 'README.md'), 'utf8');
    const pluginUiSkill = fs.readFileSync(
      path.join(REPO_ROOT, 'plugins', 'nulweld', 'skills', 'nulweld-ui-page', 'SKILL.md'),
      'utf8',
    );

    for (const [label, content] of [
      ...Object.entries(allFiles).map(([k, v]) => [`all:${k}`, v]),
      ...Object.entries(claudeFiles).map(([k, v]) => [`claude:${k}`, v]),
      ['plugins/nulweld/rules/AGENTS.md', pluginRules],
      ['plugins/nulweld/README.md', pluginReadme],
      ['plugins/nulweld/skills/nulweld-ui-page/SKILL.md', pluginUiSkill],
    ]) {
      assert.equal(/\b(?:Rc|Nc)Dialog\b/.test(content), false, `Found nonexistent Dialog symbol in ${label}`);
      assert.equal(/\bRc(?:\*|[A-Z]\w*)/.test(content), false, `Found legacy Rc* symbol in ${label}`);
    }
    assert.ok(allFiles['AGENTS.md'].includes('NcDialogHost'));
    assert.ok(allFiles['AGENTS.md'].includes('DIALOG_TOKEN'));
    assert.ok(pluginRules.includes('NcDialogHost'));
    assert.ok(pluginRules.includes('DIALOG_TOKEN'));
    assert.ok(pluginUiSkill.includes('NcDialogHost'));
    assert.ok(pluginUiSkill.includes('DIALOG_TOKEN'));

    // M-4: Both shared plugin agents support Claude Code + Antigravity read-only tools & disallow writes
    for (const agentFile of ['nulweld-app-reviewer.md', 'nulweld-architect.md']) {
      const text = fs.readFileSync(path.join(REPO_ROOT, 'plugins', 'nulweld', 'agents', agentFile), 'utf8');
      for (const requiredTool of [
        'read_file',
        'run_command',
        'Read',
        'Grep',
        'Glob',
        'Bash',
        'mcp__nulweld__nulweld_docs',
        'mcp__nulweld__nulweld_ui_tokens',
        'mcp__nulweld__nulweld_workspace_graph',
        'mcp__nulweld__nulweld_audit',
        'mcp__nulweld__nulweld_live_introspect',
      ]) {
        assert.ok(text.includes(`- ${requiredTool}`), `Missing tool ${requiredTool} in ${agentFile}`);
      }
      assert.equal(
        text.includes('mcp__nulweld__nulweld_generate'),
        false,
        `Read-only agent ${agentFile} must not include write-capable nulweld_generate`,
      );
      assert.equal(
        text.includes('mcp__nulweld__nulweld_db_status'),
        false,
        `Read-only agent ${agentFile} must not include code-executing nulweld_db_status`,
      );
      assert.ok(text.includes('disallowedTools:'), `Missing disallowedTools in ${agentFile}`);
      for (const denied of ['write_file', 'edit_file', 'Write', 'Edit', 'NotebookEdit']) {
        assert.ok(text.includes(`- ${denied}`), `Missing disallowed tool ${denied} in ${agentFile}`);
      }
    }

    // L-1: includeMcp: false does not claim .mcp.json or .vscode/mcp.json is configured
    const noMcpFiles = buildConsumerAiFiles({ agents: 'all', includeMcp: false });
    assert.equal(noMcpFiles['.mcp.json'], undefined);
    assert.equal(noMcpFiles['.vscode/mcp.json'], undefined);
    assert.equal(noMcpFiles['CLAUDE.md'].includes('.mcp.json'), false);
    assert.ok(noMcpFiles['CLAUDE.md'].includes('nulweld mcp'));
    assert.equal(noMcpFiles['.github/copilot-instructions.md'].includes('.vscode/mcp.json'), false);
    assert.ok(noMcpFiles['.github/copilot-instructions.md'].includes('nulweld mcp'));
  });

  it('M-5 & init --agents E2E: rejects invalid/missing/null-byte/non-dir/symlinked --dir without modifying parent workspace, and supports `nulweld init --agents`', async () => {
    const ws = makeTempDir('ai-dir-validation-');
    const parentWs = path.join(ws, 'parent-ws');
    await initProject({ dir: parentWs, preset: 'frontend', silent: true });
    const sentinelAgents = '# SENTINEL PARENT AGENTS\n';
    fs.writeFileSync(path.join(parentWs, 'AGENTS.md'), sentinelAgents, 'utf8');

    // 1. CLI `nulweld ai sync --dir --agents claude` (missing --dir value)
    const missingVal = spawnSync(
      process.execPath,
      [CLI_ENTRY, 'ai', 'sync', '--dir', '--agents', 'claude'],
      { cwd: parentWs, encoding: 'utf8' },
    );
    assert.notEqual(missingVal.status, 0);
    assert.match(missingVal.stderr, /Invalid --dir value/i);
    assert.equal(fs.readFileSync(path.join(parentWs, 'AGENTS.md'), 'utf8'), sentinelAgents);

    // 2. CLI `nulweld ai sync --dir=` (empty value)
    const emptyVal = spawnSync(
      process.execPath,
      [CLI_ENTRY, 'ai', 'sync', '--dir='],
      { cwd: parentWs, encoding: 'utf8' },
    );
    assert.notEqual(emptyVal.status, 0);
    assert.match(emptyVal.stderr, /Invalid --dir value/i);
    assert.equal(fs.readFileSync(path.join(parentWs, 'AGENTS.md'), 'utf8'), sentinelAgents);

    // 3. CLI `nulweld mcp --dir=` (empty value)
    const badMcpDir = spawnSync(process.execPath, [CLI_ENTRY, 'mcp', '--dir='], { encoding: 'utf8' });
    assert.notEqual(badMcpDir.status, 0);
    assert.match(badMcpDir.stderr, /Invalid --dir value/i);

    // 4. CLI `nulweld ai sync --dir ./nonexistent-subdir` inside workspace must fail and NOT touch parent AGENTS.md
    const missingSubdir = spawnSync(
      process.execPath,
      [CLI_ENTRY, 'ai', 'sync', '--dir', './nonexistent-subdir'],
      { cwd: parentWs, encoding: 'utf8' },
    );
    assert.notEqual(missingSubdir.status, 0);
    assert.match(missingSubdir.stderr, /does not exist/i);
    assert.equal(fs.existsSync(path.join(parentWs, 'nonexistent-subdir')), false);
    assert.equal(fs.readFileSync(path.join(parentWs, 'AGENTS.md'), 'utf8'), sentinelAgents);

    // 5. Direct programmatic API: null byte, file path (`package.json`), nonexistent outside workspace
    assert.throws(
      () => initConsumerAi({ dir: path.join(parentWs, 'bad\0dir'), force: true, silent: true }),
      /null bytes/i,
    );
    assert.throws(
      () => initConsumerAi({ dir: path.join(parentWs, 'package.json'), force: true, silent: true }),
      /not a directory/i,
    );
    assert.throws(
      () => initConsumerAi({ dir: path.join(ws, 'does-not-exist-outside'), force: true, silent: true }),
      /does not exist/i,
    );
    assert.equal(fs.existsSync(path.join(ws, 'does-not-exist-outside')), false);
    assert.equal(fs.readFileSync(path.join(parentWs, 'AGENTS.md'), 'utf8'), sentinelAgents);

    // 6. Symlinked .cursor/ directory and (where platform permits) symlinked CLAUDE.md are rejected without escaping
    const outsideVictim = path.join(ws, 'outside-victim');
    fs.mkdirSync(outsideVictim, { recursive: true });
    const symlinkWs = path.join(ws, 'symlink-ws');
    await initProject({ dir: symlinkWs, preset: 'frontend', ai: false, silent: true });
    const dirLinkType = process.platform === 'win32' ? 'junction' : 'dir';
    fs.symlinkSync(outsideVictim, path.join(symlinkWs, '.cursor'), dirLinkType);
    assert.throws(
      () => initConsumerAi({ dir: symlinkWs, agents: 'cursor', force: true, silent: true }),
      /symlink|escap/i,
    );
    assert.equal(fs.existsSync(path.join(outsideVictim, 'mcp.json')), false);

    const outsideFile = path.join(ws, 'outside-claude.md');
    fs.writeFileSync(outsideFile, '# OUTSIDE\n', 'utf8');
    let createdFileLink = false;
    try {
      fs.symlinkSync(outsideFile, path.join(symlinkWs, 'CLAUDE.md'), 'file');
      createdFileLink = true;
    } catch (err) {
      if (err?.code !== 'EPERM') throw err;
    }
    if (createdFileLink) {
      assert.throws(
        () => initConsumerAi({ dir: symlinkWs, agents: 'claude', force: true, silent: true }),
        /symlink|escap/i,
      );
      assert.equal(fs.readFileSync(outsideFile, 'utf8'), '# OUTSIDE\n');
    }

    // 7. End-to-end `nulweld init <dir> --preset frontend --agents claude,cursor --yes`
    const initTarget = path.join(ws, 'e2e-agents-app');
    const e2eInit = spawnSync(
      process.execPath,
      [CLI_ENTRY, 'init', initTarget, '--preset', 'frontend', '--agents', 'claude,cursor', '--yes'],
      { encoding: 'utf8' },
    );
    assert.equal(e2eInit.status, 0, e2eInit.stderr);
    assert.equal(fs.existsSync(path.join(initTarget, 'CLAUDE.md')), true);
    assert.equal(fs.existsSync(path.join(initTarget, '.mcp.json')), true);
    assert.equal(fs.existsSync(path.join(initTarget, '.cursor', 'rules', 'nulweld.mdc')), true);
    assert.equal(fs.existsSync(path.join(initTarget, '.cursor', 'mcp.json')), true);
    assert.equal(fs.existsSync(path.join(initTarget, 'AGENTS.md')), false);
    assert.equal(fs.existsSync(path.join(initTarget, '.agents')), false);
    assert.equal(fs.existsSync(path.join(initTarget, '.github', 'copilot-instructions.md')), false);
    assert.equal(fs.existsSync(path.join(initTarget, '.vscode', 'mcp.json')), false);

    const e2eAudit = auditProject({ dir: initTarget, silent: true });
    assert.equal(e2eAudit.ok, true, JSON.stringify(e2eAudit.violations));
  });
});
