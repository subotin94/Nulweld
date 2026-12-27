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
  startMcpServer,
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
  it('scaffolds consumer AGENTS.md, .agents/ rules/skills/agent, and .mcp.json by default with 0 audit violations', async () => {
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

    const agentsMd = fs.readFileSync(path.join(dir, 'AGENTS.md'), 'utf8');
    assert.ok(agentsMd.includes('@Signal()'));
    assert.ok(agentsMd.includes('nulweld mcp'));
    assert.ok(agentsMd.includes('orders-app-web'));
    assert.ok(agentsMd.includes('orders-app-api'));

    const mcpJson = JSON.parse(fs.readFileSync(path.join(dir, '.mcp.json'), 'utf8'));
    assert.deepEqual(mcpJson.mcpServers.nulweld, { command: 'nulweld', args: ['mcp'] });

    const audit = auditProject({ dir, silent: true });
    assert.equal(audit.ok, true, `Expected 0 audit violations, got: ${JSON.stringify(audit.violations)}`);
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

    // UI components + Fluent CSS tokens lookup
    const uiRes = await handler.handleMessage({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'nulweld_ui_tokens', arguments: { query: 'primary', limit: 25 } },
    });
    const uiJson = JSON.parse(uiRes.result.content[0].text);
    assert.ok(uiJson.totals.components >= 30, `Expected >=30 UI components, got ${uiJson.totals.components}`);
    assert.ok(uiJson.totals.tokens >= 500, `Expected >=500 Fluent tokens, got ${uiJson.totals.tokens}`);
    assert.ok(uiJson.tokens.length > 0);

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

  it('ships a valid Antigravity plugin bundle in plugins/nulweld/', () => {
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

    const rulesText = fs.readFileSync(path.join(pluginRoot, 'rules', 'AGENTS.md'), 'utf8');
    assert.equal(rulesText.startsWith('---'), false, 'Plugin rules/AGENTS.md must be plain markdown without frontmatter');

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
});
