#!/usr/bin/env node
/**
 * Zero-dependency `llms.txt` & `llms-full.txt` generator for the Nulweld docs portal (`apps/demo/`).
 *
 * Builds:
 * - `apps/demo/llms.txt`: Compact machine-readable index & quick-start map for AI coding agents.
 * - `apps/demo/llms-full.txt`: Consolidated consumer reference assembled from `docs/*.md` and
 *   all 12 `packages/*\/AGENTS.md` files.
 *
 * Usage:
 *   node scripts/generate-llms-txt.mjs [--out <dir>] [--silent]
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

function isPathInsideDir(rootDir, targetPath) {
  const normRoot = process.platform === 'win32' ? path.resolve(rootDir).toLowerCase() : path.resolve(rootDir);
  const normTarget = process.platform === 'win32' ? path.resolve(targetPath).toLowerCase() : path.resolve(targetPath);
  const rel = path.relative(normRoot, normTarget);
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel));
}

function assertNoSymlinkPath(targetPath, safeRoots = []) {
  const resolvedTarget = path.resolve(targetPath);
  const fsRoot = path.parse(resolvedTarget).root;
  let anchor = fsRoot;
  for (const rawRoot of safeRoots) {
    if (!rawRoot) continue;
    const cand = path.resolve(rawRoot);
    if (!isPathInsideDir(cand, resolvedTarget) || cand.length <= anchor.length) continue;
    try {
      if (fs.lstatSync(cand).isSymbolicLink()) continue;
    } catch {
      continue;
    }
    anchor = cand;
  }

  const rel = path.relative(anchor, resolvedTarget);
  const segments = rel ? rel.split(path.sep).filter(Boolean) : [];
  let cur = anchor;

  if (segments.length === 0 && anchor !== fsRoot) {
    try {
      if (fs.lstatSync(cur).isSymbolicLink()) {
        throw new Error(`Refusing to write llms.txt output through symlinked path: ${cur}`);
      }
    } catch (err) {
      if (err?.code !== 'ENOENT') throw err;
    }
    return;
  }

  for (const seg of segments) {
    cur = path.join(cur, seg);
    let st = null;
    try {
      st = fs.lstatSync(cur);
    } catch (err) {
      if (err?.code === 'ENOENT') {
        break;
      }
      throw err;
    }
    if (st.isSymbolicLink()) {
      throw new Error(`Refusing to write llms.txt output through symlinked path: ${cur}`);
    }
  }
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

const DOC_ORDER = [
  'GETTING_STARTED.md',
  'CLI_AND_DEPLOYMENT.md',
  'BACKEND_ARCHITECTURE.md',
  'SERVER_GUIDE.md',
  'ORM_GUIDE.md',
  'SCHEMA_AND_RPC.md',
  'DEVTOOLS_AND_ADMIN.md',
];

const PORTAL_GUIDES = [
  { slug: 'getting-started', title: 'Getting Started' },
  { slug: 'workspace-monorepo', title: 'Workspace & Monorepo Architecture' },
  { slug: 'shared-libs-boundaries', title: 'Shared Libraries & Module Boundaries' },
  { slug: 'core-signals', title: 'Core Signals, Components & Primitives' },
  { slug: 'frontend-di-plugins', title: 'Frontend DI, Context & Custom Plugins' },
  { slug: 'router-i18n-http', title: 'Router Guards, i18n & Typed HTTP RPC' },
  { slug: 'ui-design-system', title: 'Nulweld Components (Nc*) & Fluent Tokens' },
  { slug: 'server-kernel', title: 'Backend Server Kernel & Standalone API' },
  { slug: 'backend-services-di', title: 'Backend Services, Providers & Scopes' },
  { slug: 'middleware-guards-pipeline', title: 'Middleware, Custom Guards, Pipes & Filters' },
  { slug: 'auth-security-realtime', title: 'Auth, Security, Realtime & Testing' },
  { slug: 'orm-database', title: 'Data Mapper ORM, Scopes & Migrations' },
  { slug: 'schema-validation', title: 'Isomorphic Schema & DTO Validation' },
  { slug: 'fullstack-ssr-architecture', title: 'Full-Stack Wiring, Single-Port SSR & ERP Blueprint' },
  { slug: 'devtools-admin', title: 'DevTools & RBAC Admin Panel' },
  { slug: 'cli-deployment', title: 'CLI, Workspace Graph & Production Builds' },
  { slug: 'ai-mcp-workflows', title: 'AI Tooling, Built-In MCP Server & llms.txt' },
];

const PACKAGE_ORDER = [
  { dir: 'core', name: '@nulweld/web', summary: 'Signals, VDOM, Class Components & Decorators, DI, Lifecycle, SSR/Hydration' },
  { dir: 'router', name: '@nulweld/router', summary: 'SPA Router (createRouter, RouterView, Link, guards & loaders)' },
  { dir: 'i18n', name: '@nulweld/i18n', summary: 'Reactive i18n & Intl formatters' },
  { dir: 'http', name: '@nulweld/http', summary: 'Native Fetch & Typed Full-Stack RPC Client (createTypedClient)' },
  { dir: 'schema', name: '@nulweld/schema', summary: 'Isomorphic fluent schemas + class-validator / class-transformer DTOs + Standard Schema v1' },
  { dir: 'orm', name: '@nulweld/orm', summary: 'Data Mapper ORM (@Entity, Repository, QueryBuilder, Migrations, SQLite/PG/MySQL drivers)' },
  { dir: 'server', name: '@nulweld/server', summary: 'NestJS-inspired Node 24 DI/Modules, Auth, RBAC, WebSockets, SSE, WebAppModule SSR/SPA' },
  { dir: 'components', name: '@nulweld/components', summary: '38 Fluent Nulweld Components (Nc*) styled by @nulweld/styles' },
  { dir: 'styles', name: '@nulweld/styles', summary: '775 Fluent Light/Dark design tokens & 30 component stylesheets' },
  { dir: 'devtools', name: '@nulweld/devtools', summary: 'Opt-in API Explorer, ORM Entity Graph & DI Inspector (/__devtools)' },
  { dir: 'admin', name: '@nulweld/admin', summary: 'Opt-in RBAC-protected Fluent Admin Panel (/admin)' },
  { dir: 'cli', name: '@nulweld/cli', summary: 'Nx-class Workspace CLI, TSX/SCSS compilers, Dev Watcher, AI Kit & Built-In MCP Server' },
];

export function generateLlmsTxt({ rootDir = REPO_ROOT, outDir = path.join(REPO_ROOT, 'apps', 'demo'), silent = false } = {}) {
  const pkgJson = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8'));
  const version = pkgJson.version || '0.1.0';

  const llmsLines = [
    `# Nulweld v${version}`,
    '',
    '> 100% zero-dependency, native-ESM full-stack web application framework for Node 24+ and modern browsers: native .tsx & .scss, Signals & class decorators, 38 Nulweld Components (Nc*), isomorphic schema + class-validator DTOs, standalone Data Mapper ORM, NestJS-inspired backend, DevTools, Admin panel, Nx-class workspace CLI, and built-in MCP server (`nulweld mcp`).',
    '',
    '## Links',
    '',
    '- [Website & Docs](https://nulweld.dev)',
    '- [npm (`nulweld`)](https://www.npmjs.com/package/nulweld)',
    '- [npm (`create-nulweld`)](https://www.npmjs.com/package/create-nulweld)',
    '- [GitHub Repository](https://github.com/subotin94/Nulweld)',
    '- [Issues](https://github.com/subotin94/Nulweld/issues)',
    '',
    '## Key Principles for AI Agents',
    '',
    '- **Zero external dependencies** in core packages; use `@nulweld/*` packages directly instead of React, NestJS, TypeORM, Zod, Axios, or Tailwind.',
    '- **Frontend ergonomics:** Use `@Component()`, `@Signal()`, `@Computed()`, `@Effect()` or `signal()`/`computed()`/`effect()` from `@nulweld/web` (never React-style `use*` prefixes).',
    '- **Styling:** Use the 38 Nulweld Components (`Nc*`) from `@nulweld/components` and `var(--...)` tokens from `@nulweld/styles/tokens.css` in `.scss` for automatic Light/Dark theme parity.',
    '- **Runtime boundaries:** Browser apps (`runtime: browser`, `.tsx`) never import `node:*` or `@nulweld/{orm,server,admin,devtools}`; shared DTOs belong in `runtime: isomorphic` libraries under `libs/`.',
    '- **Live Agent Tooling:** Run `nulweld mcp` (stdio MCP server), `nulweld audit --json`, `nulweld lint --json`, `nulweld graph --format json`, `nulweld db:status --json`, and `nulweld ai init` / `nulweld ai sync` inside consumer workspaces.',
    '',
    '## Essential Commands',
    '',
    '```bash',
    'nulweld init my-app --preset fullstack --render ssr   # Scaffolds workspace + multi-agent AI configs (--agents all|universal,claude,cursor,copilot)',
    'nulweld g app <name> --type fullstack|frontend|backend',
    'nulweld g lib <name> --runtime isomorphic|browser|node',
    'nulweld g resource <name> --project <api-project>     # Full-stack vertical slice (DTO, @Entity, Service, Controller, Test)',
    'nulweld ai init [--agents claude,cursor]              # Add missing multi-agent AI context files (AGENTS.md, CLAUDE.md, .cursor/, Copilot, MCP)',
    'nulweld ai sync                                       # Refresh existing AI context files & merge nulweld MCP config',
    'nulweld mcp                                           # Start built-in zero-dep MCP server (docs, tokens, graph, audit, DevTools)',
    'nulweld audit --json                                  # Machine-readable security, token & boundary verification',
    'nulweld db:generate <name> && nulweld db:migrate',
    '```',
    '',
    '## Guides',
    '',
    ...PORTAL_GUIDES.map((g) => `- [${g.title}](/docs/${g.slug})`),
    '',
    '## Official Packages (`node_modules/@nulweld/<pkg>/AGENTS.md`)',
    '',
    ...PACKAGE_ORDER.map(
      (p) => `- **[${p.name}](https://www.npmjs.com/package/${p.name})** (\`packages/${p.dir}/AGENTS.md\`): ${p.summary}`,
    ),
    '',
    '## Full Consolidated Documentation',
    '',
    '- [llms-full.txt](/llms-full.txt): Complete offline reference combining all guides and all 12 package `AGENTS.md` manuals.',
    '',
  ];

  const fullSections = [
    `# Nulweld v${version} — Complete AI Agent Reference (llms-full.txt)`,
    '',
    'Generated directly from Nulweld source documentation and package `AGENTS.md` manuals.',
    '',
  ];

  for (const docFile of DOC_ORDER) {
    const abs = path.join(rootDir, 'docs', docFile);
    if (!fs.existsSync(abs)) continue;
    fullSections.push(`\n---\n\n<!-- source: docs/${docFile} -->\n`);
    fullSections.push(fs.readFileSync(abs, 'utf8').replace(/\r\n?/g, '\n').trim());
  }

  for (const pkg of PACKAGE_ORDER) {
    const abs = path.join(rootDir, 'packages', pkg.dir, 'AGENTS.md');
    if (!fs.existsSync(abs)) continue;
    fullSections.push(`\n---\n\n<!-- source: packages/${pkg.dir}/AGENTS.md (${pkg.name}) -->\n`);
    fullSections.push(fs.readFileSync(abs, 'utf8').replace(/\r\n?/g, '\n').trim());
  }

  const resolvedOutDir = path.resolve(outDir);
  const llmsPath = path.join(resolvedOutDir, 'llms.txt');
  const llmsFullPath = path.join(resolvedOutDir, 'llms-full.txt');
  const safeRoots = [os.tmpdir(), rootDir];
  for (const target of [resolvedOutDir, llmsPath, llmsFullPath]) {
    assertNoSymlinkPath(target, safeRoots);
  }
  fs.mkdirSync(resolvedOutDir, { recursive: true });
  const llmsContent = llmsLines.join('\n');
  const llmsFullContent = fullSections.join('\n') + '\n';

  fs.writeFileSync(llmsPath, llmsContent, 'utf8');
  fs.writeFileSync(llmsFullPath, llmsFullContent, 'utf8');

  const llmsBytes = Buffer.byteLength(llmsContent, 'utf8');
  const llmsFullBytes = Buffer.byteLength(llmsFullContent, 'utf8');
  if (!silent) {
    console.log(
      `[sync:llms] Wrote ${path.relative(rootDir, llmsPath)} (${llmsBytes} B) and ${path.relative(rootDir, llmsFullPath)} (${llmsFullBytes} B)`,
    );
  }

  return { llmsPath, llmsFullPath, llmsBytes, llmsFullBytes };
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  const outIdx = process.argv.indexOf('--out');
  const rawOut = outIdx !== -1 ? process.argv[outIdx + 1] : null;
  if (outIdx !== -1 && (!rawOut || rawOut.startsWith('-'))) {
    console.error('Missing directory argument for --out.');
    process.exit(1);
  }
  const outDir = rawOut
    ? path.resolve(process.cwd(), rawOut)
    : path.join(REPO_ROOT, 'apps', 'demo');
  const silent = process.argv.includes('--silent');
  generateLlmsTxt({ outDir, silent });
}
