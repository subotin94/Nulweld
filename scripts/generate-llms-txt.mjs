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
import path from 'node:path';
import { fileURLToPath } from 'node:url';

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
  { slug: 'core-signals', title: 'Core Signals, Components & Primitives' },
  { slug: 'frontend-di-plugins', title: 'Frontend DI, Context & Custom Plugins' },
  { slug: 'router-i18n-http', title: 'Router Guards, i18n & Typed HTTP RPC' },
  { slug: 'ui-design-system', title: 'Nulweld Components (Nc*) & Fluent Tokens' },
  { slug: 'schema-validation', title: 'Isomorphic Schema & DTO Validation' },
  { slug: 'server-kernel', title: 'Backend Server Kernel & DI Modules' },
  { slug: 'backend-services-di', title: 'Backend Services, Providers & Scopes' },
  { slug: 'middleware-guards-pipeline', title: 'Middleware, Custom Guards, Pipes & Filters' },
  { slug: 'auth-security-realtime', title: 'Auth, Security, Realtime & Testing' },
  { slug: 'orm-database', title: 'Data Mapper ORM, Scopes & Migrations' },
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
    ...PACKAGE_ORDER.map((p) => `- **${p.name}** (\`packages/${p.dir}/AGENTS.md\`): ${p.summary}`),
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
    fullSections.push(fs.readFileSync(abs, 'utf8').trim());
  }

  for (const pkg of PACKAGE_ORDER) {
    const abs = path.join(rootDir, 'packages', pkg.dir, 'AGENTS.md');
    if (!fs.existsSync(abs)) continue;
    fullSections.push(`\n---\n\n<!-- source: packages/${pkg.dir}/AGENTS.md (${pkg.name}) -->\n`);
    fullSections.push(fs.readFileSync(abs, 'utf8').trim());
  }

  fs.mkdirSync(outDir, { recursive: true });
  const llmsPath = path.join(outDir, 'llms.txt');
  const llmsFullPath = path.join(outDir, 'llms-full.txt');
  for (const target of [outDir, llmsPath, llmsFullPath]) {
    try {
      if (fs.lstatSync(target).isSymbolicLink()) {
        throw new Error(`Refusing to write llms.txt output through symlinked path: ${target}`);
      }
    } catch (err) {
      if (err?.code !== 'ENOENT') throw err;
    }
  }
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
