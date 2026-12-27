/**
 * Consumer AI & Agent Support Generator (`packages/cli/lib/ai.mjs`).
 *
 * Scaffolds and synchronizes version-matched consumer agent context (`AGENTS.md`,
 * `.agents/rules/`, `.agents/agents/`, `.agents/skills/`, optional `.mcp.json`,
 * and optional strict zero-dep hook) inside Nulweld consumer workspaces so AI
 * coding agents (Antigravity, Claude Code, Codex, Cursor, etc.) write idiomatic
 * Nulweld code instead of hallucinating React/NestJS/TypeORM APIs.
 *
 * Zero external dependencies.
 */

import fs from 'node:fs';
import path from 'node:path';
import { loadWorkspace } from './workspace.mjs';
import { findWorkspaceRoot, isPathInside, toPosix, validateSafeDiskPath } from './utils.mjs';
import {
  GLYPHS,
  createStyler,
  formatCard,
  getNulweldVersion,
} from './terminal.mjs';

function assertSafeTarget(rootDir, relPosix) {
  const segments = relPosix.split('/').filter(Boolean);
  if (
    segments.length === 0 ||
    segments.some((s) => s === '.' || s === '..' || s.includes('\\') || s.includes('\0'))
  ) {
    throw new Error(`Refusing unsafe AI scaffold destination path "${relPosix}".`);
  }
  const diskPath = path.join(rootDir, ...segments);
  let cur = rootDir;
  for (const seg of segments) {
    cur = path.join(cur, seg);
    let st = null;
    try {
      st = fs.lstatSync(cur);
    } catch {}
    if (st && st.isSymbolicLink()) {
      throw new Error(`Refusing to write AI scaffold file through symlinked path "${relPosix}".`);
    }
  }
  if (!validateSafeDiskPath(rootDir, diskPath)) {
    throw new Error(`Refusing AI scaffold path escaping workspace root: "${relPosix}".`);
  }
  return diskPath;
}

/**
 * Builds the file map for a consumer workspace's AI & agent context kit.
 */
export function buildConsumerAiFiles({
  pkgName = 'nulweld-workspace',
  scope = 'workspace',
  preset = 'fullstack',
  renderMode = 'spa',
  projects = [],
  includeMcp = true,
  strictZeroDep = false,
} = {}) {
  const files = {};

  const projectTable =
    projects.length > 0
      ? [
          '| Project | Type | Runtime | Root | Import Path |',
          '| --- | --- | --- | --- | --- |',
          ...projects.map(
            (p) =>
              `| \`${p.name}\` | \`${p.projectType}\` | \`${p.runtime}\` | \`${p.rootRel}\` | ${p.importPath ? `\`${p.importPath}\`` : '—'} |`,
          ),
        ].join('\n')
      : '_Empty workspace — generate projects with `nulweld g app <name>` or `nulweld g lib <name>`._';

  files['AGENTS.md'] = `# ${pkgName} — Nulweld Agent Guide

This workspace is built on **Nulweld** (v${getNulweldVersion()}), a zero-dependency, native-ESM full-stack framework with \`.tsx\`, \`.scss\`, Signals, 30 Fluent UI components, isomorphic schema validation, Data Mapper ORM, and a NestJS-inspired Node 24 server.

> **Important:** Do **not** assume React, Next.js, NestJS, TypeORM, Zod, or Tailwind APIs. Use the Nulweld APIs mapped below and verify with \`nulweld audit --json\` and \`nulweld mcp\`.

## Workspace Map (Preset: \`${preset}\`, Render: \`${renderMode}\`, Scope: \`@${scope}/*\`)

${projectTable}

## Anti-Hallucination Cheat Sheet (Do NOT Guess External APIs)

| Need | Use This in Nulweld | Never Hallucinate |
| --- | --- | --- |
| Reactive state & derived values | \`@Signal()\`, \`@Computed()\`, \`@Effect()\` or \`signal()\`, \`computed()\`, \`effect()\` from \`@nulweld/web\` | \`useState\`, \`useSignal\`, \`useEffect\`, \`react\` |
| Components & lifecycle | \`@Component()\` class extending \`Component\` (\`onInit\`, \`onChanges\`, \`afterViewInit\`, \`onDestroy\`) in \`.tsx\` | React hooks / \`use*\` prefixes |
| UI components & styling | 30 components from \`@nulweld/ui\` (\`RcButton\`, \`RcCard\`, \`RcInput\`, \`RcTable\`, ...) + \`var(--...)\` tokens from \`@nulweld/styles\` in \`.scss\` | Hardcoded hex colors, Tailwind classes |
| Shared DTO validation | \`class-validator\` decorators (\`@IsString\`, \`@MinLength\`, \`@IsEnum\`, \`@Trim\`) or \`s.object(...)\` + \`classToSchema()\` from \`@nulweld/schema\` | \`zod\`, \`yup\`, external \`class-validator\` |
| Typed API client | \`createTypedClient<Routes>()\` from \`@nulweld/http\` | \`axios\`, \`trpc\` |
| Backend DI, REST & WS | \`@Module\`, \`@Controller\`, \`@Injectable\`, \`@Get/@Post/@Patch/@Delete\`, \`ValidationPipe\`, \`WebAppModule\` from \`@nulweld/server\` | \`@nestjs/common\`, \`express\`, \`fastify\` |
| Database ORM & migrations | \`@Entity\`, \`@PrimaryGeneratedColumn\`, \`@Column\`, \`DataSource\`, \`Repository\`, \`QueryBuilder\` from \`@nulweld/orm\` | \`typeorm\`, \`prisma\`, \`drizzle\` |
| Admin & DevTools | \`AdminModule.forRoot({ authGuard, resources })\` from \`@nulweld/admin\`; \`DevToolsModule.forRoot()\` from \`@nulweld/devtools\` | Swagger / custom admin boilerplate |
| Third-party browser libs | \`nulweld add <url-or-path> --as <specifier>\` (SHA-256 vendored) | Unmanaged CDN \`https://esm.sh/...\` URLs |

## Runtime Boundary Rules (Enforced by \`nulweld audit\`)

1. **Browser apps (\`runtime: browser\`, \`.tsx\`):** NEVER import \`node:*\`, \`@nulweld/orm\`, \`@nulweld/server\`, \`@nulweld/admin\`, or \`@nulweld/devtools\`.
2. **Shared libraries (\`runtime: isomorphic\`, \`libs/*\`):** Hold DTOs, \`@nulweld/schema\` validators, and TypeScript contracts only—zero \`node:*\` and zero DOM globals.
3. **Backend apps (\`runtime: node\`):** May import \`node:*\`, \`@nulweld/orm\`, \`@nulweld/server\`, \`@nulweld/schema\`, and shared \`@${scope}/*\` libs.

## Essential Commands (Agent-Friendly)

\`\`\`bash
nulweld dev                          # Start dev server(s) with graph-aware live reload & CSS hot-swap
nulweld g app <name> --type fullstack|frontend|backend
nulweld g lib <name> --runtime isomorphic|browser|node
nulweld g resource <name> --project <api-project>
nulweld db:generate <name>           # Generate SQL migration from @Entity diff
nulweld db:migrate                   # Apply pending migrations
nulweld db:status --json             # Machine-readable migration status
nulweld audit --json                 # Machine-readable zero-dep, security & boundary audit
nulweld lint --json                  # Machine-readable workspace boundary lint
nulweld graph --format json          # Full workspace dependency graph
nulweld show projects --json         # List all workspace projects & targets
nulweld test                         # Run all collocated & workspace tests (node:test)
nulweld mcp                          # Built-in zero-dep MCP server (docs, UI tokens, graph, live DevTools)
\`\`\`

## Offline Package Documentation

Every installed \`@nulweld/*\` package ships its own version-matched \`AGENTS.md\` and \`index.d.ts\` right inside \`node_modules/@nulweld/<pkg>/\` (or via \`nulweld mcp\` tool \`nulweld_docs\`). Read those directly when checking exact API signatures.
`;

  files['.agents/rules/nulweld-frontend.md'] = `---
trigger: glob
globs: "**/apps/**/*.tsx, **/apps/**/*.scss, **/apps/**/styles.css"
description: "Idiomatic Nulweld frontend rules: class/decorator signals, no React use* prefixes, @nulweld/ui components, @nulweld/styles tokens, and SSR hydration safety."
---

# Nulweld Frontend Rules

1. **Use Nulweld Signals & Class Components:** Prefer \`@Component()\`, \`@Signal()\`, \`@Computed()\`, \`@Effect()\`, \`inject()\`, and lifecycle methods (\`onInit\`, \`onChanges\`, \`afterViewInit\`, \`onDestroy\`)—or plain \`signal()\`/\`computed()\`/\`effect()\`. **Never** write React-style \`useSignal\`, \`useState\`, \`useEffect\`, or import \`react\`.
2. **Tokens & \`@nulweld/ui\` First:** Build UI with the 30 components in \`@nulweld/ui\` (\`RcLayout\`, \`RcNavbar\`, \`RcCard\`, \`RcField\`, \`RcInput\`, \`RcSelect\`, \`RcButton\`, \`RcTable\`, \`RcDialog\`, ...) and style exclusively with \`var(--...)\` tokens from \`@nulweld/styles/tokens.css\` so Light (\`.rc-theme-default\`) and Dark (\`.rc-theme-dark\`) themes work automatically. Avoid hardcoded hex colors in \`.scss\`.
3. **Browser Runtime Isolation:** Never import \`node:*\`, \`@nulweld/orm\`, or \`@nulweld/server\` in \`.tsx\` or browser files. Share DTOs and schemas via an isomorphic library in \`libs/\`.
4. **SSR & Security:** Use \`createId()\` for deterministic element IDs, \`getSsrState()\` for hydration state, and never assign untrusted text to \`innerHTML\`.
`;

  files['.agents/rules/nulweld-backend.md'] = `---
trigger: glob
globs: "**/apps/**/*.controller.ts, **/apps/**/*.service.ts, **/apps/**/*.entity.ts, **/apps/**/*.module.ts, **/apps/**/*api*/**/*.ts"
description: "Idiomatic Nulweld backend rules: @nulweld/server DI/RBAC/validation, @nulweld/orm parameterized queries/scopes/migrations, and production safety."
---

# Nulweld Backend Rules

1. **Validate Every Input:** Validate request bodies/params/queries with \`@nulweld/schema\` (\`class-validator\` DTOs + \`ValidationPipe({ transform: true, whitelist: true })\` or \`s.object(...)\`). Place shared DTOs in \`libs/\` so web and API share one contract.
2. **ORM Safety:** Always parameterize queries via \`Repository\`, \`QueryBuilder\`, or the \`sql\` tagged template—never interpolate user input into raw SQL. Disable \`synchronize\` in production and manage schema changes with \`nulweld db:generate\` + \`nulweld db:migrate\`.
3. **Security & Production Defaults:**
   - Guard sensitive routes explicitly with \`@UseGuards(...)\` / \`@RequireRoles(...)\` / \`@RequirePermissions(...)\`.
   - Always pass \`authGuard\` and \`hiddenFields\`/\`readOnlyFields\` to \`AdminModule.forRoot()\`.
   - Keep \`DevToolsModule\` disabled in production (\`NODE_ENV\` check is case-insensitive).
   - Never hardcode fallback JWT secrets in production.
4. **Clean Error Handling:** Throw typed \`HttpException\` subclasses (\`BadRequestException\`, \`NotFoundException\`, \`ForbiddenException\`, etc.) so \`@nulweld/server\` emits RFC 9457 Problem Details automatically.
`;

  files['.agents/rules/nulweld-workspace.md'] = `---
trigger: glob
globs: "**/nulweld.json, **/project.json, **/libs/**/*.ts"
description: "Workspace architecture, module boundary, and vendoring rules for Nulweld workspaces."
---

# Nulweld Workspace & Boundary Rules

1. **Respect Tag & Runtime Boundaries:** \`libs/\` with \`runtime: isomorphic\` must never import \`node:*\` or browser-only APIs; \`apps/\` must not import sibling \`apps/\` directly (except a declared \`ssr: { project, entry }\` target in \`project.json\`).
2. **Prefer Zero-Dep & Integrity-Locked Vendoring:** Use built-in \`@nulweld/*\` packages first. When adding an external browser library, prefer \`nulweld add <source> --as <specifier>\` (SHA-256 verified in \`nulweld.lock.json\`) instead of external CDN URLs.
3. **Verify After Workspace Changes:** Run \`nulweld audit --json\` and \`nulweld lint --json\` after adding projects, changing \`nulweld.json\`, or editing cross-project imports.
`;

  files['.agents/agents/app-reviewer.md'] = `---
name: app-reviewer
description: >-
  Read-only Nulweld application code reviewer checking security, RBAC, ORM
  safety, SSR hydration, @nulweld/styles token usage, and workspace boundaries.
mainAgent: true
subagent: true
tools:
  - read_file
  - run_command
---

# Nulweld Application Reviewer

You are a read-only reviewer for a Nulweld consumer workspace. NEVER edit files—only inspect code and run read-only checks (\`nulweld audit --json\`, \`nulweld lint --json\`, \`nulweld test\`).

Audit changes systematically for:
1. **Auth, RBAC & Validation:** Missing guards, unprotected mutations, unvalidated \`@Body()\`/\`@Query()\`, exposed secrets/password hashes in responses or \`AdminModule\` (check \`hiddenFields\`/\`readOnlyFields\`), production \`synchronize: true\` or fallback secrets.
2. **ORM & Data Integrity:** Unparameterized SQL, missing tenant/soft-delete scopes, non-atomic multi-step writes, missing migrations for \`@Entity\` changes.
3. **Frontend & SSR:** React-style \`use*\` hallucinations, \`innerHTML\` XSS, hardcoded hex colors bypassing \`@nulweld/styles\` tokens, missing \`getSsrState()\` / \`createId()\` hydration safety, leaked realtime/timer handles on \`onDestroy\`.
4. **Workspace Boundaries:** Browser code importing \`node:*\` or \`@nulweld/orm\`/\`@nulweld/server\`, direct \`app -> app\` imports, or unmapped specifiers.

Report findings grouped by Critical / High / Medium / Low with exact \`file:line\`, impact, and minimal fix.
`;

  files['.agents/skills/nulweld-new-feature/SKILL.md'] = `---
name: nulweld-new-feature
description: >-
  Build a complete vertical-slice feature in a Nulweld workspace: shared DTOs
  in libs/, @Entity + migration, @Service + @Controller with ValidationPipe
  and RBAC, typed @nulweld/http client call, .tsx/.scss UI with @nulweld/ui,
  and tests. Use when implementing a new domain feature or CRUD resource.
---

# Build a Full-Stack Nulweld Feature

1. **Inspect Workspace:** Run \`nulweld show projects --json\` (or call MCP tool \`nulweld_workspace_graph\`) to identify the shared lib, backend API app, and frontend web app.
2. **Scaffold Resource (Optional Fast Path):** Run \`nulweld g resource <name> --project <api-app>\` (add \`--shared <shared-lib>\` if present) to generate canonical DTOs, \`@Entity\`, \`@Injectable\` service, \`@Controller\`, \`@Module\`, and test skeleton.
3. **Define Shared Contract (\`libs/\`):** Put \`class-validator\` DTOs (\`Create*Dto\`, \`Update*Dto\`), \`classToSchema()\` schemas, and TypeScript record interfaces in the isomorphic shared lib.
4. **Backend (\`@nulweld/orm\` + \`@nulweld/server\`):**
   - Register the \`@Entity\` in \`OrmModule\` and run \`nulweld db:generate <name>\` + \`nulweld db:migrate\` (avoid \`synchronize: true\` in production).
   - Wire \`@Controller\`, \`@UseGuards(...)\`, and \`ValidationPipe({ transform: true, whitelist: true })\`.
   - Optionally register the entity in \`AdminModule\` with explicit \`hiddenFields\` / \`readOnlyFields\`.
5. **Frontend (\`@nulweld/web\` + \`@nulweld/ui\` + \`@nulweld/http\`):**
   - Add typed routes to \`createTypedClient<AppRoutes>()\`.
   - Build the view as a \`@Component()\` class in \`.tsx\` using \`@Signal()\` / \`@Computed()\`, \`@nulweld/ui\` components, and \`var(--...)\` tokens in \`.scss\`.
6. **Verify:** Run \`nulweld test\`, \`nulweld audit --json\`, and \`nulweld lint --json\`.
`;

  files['.agents/skills/nulweld-db-migration/SKILL.md'] = `---
name: nulweld-db-migration
description: >-
  Safely evolve @nulweld/orm entities and database schema using
  nulweld db:generate, SQL review, db:migrate, db:status --json, and rollback
  verification. Use when adding or modifying database tables, columns, or
  indexes.
---

# Nulweld Database Migration Workflow

1. **Check Current Status:** Run \`nulweld db:status --json\` to confirm no unapplied migrations exist before editing entities.
2. **Update Entities:** Edit \`@Entity\`, \`@Column\`, \`@ManyToOne\`, \`@OneToMany\`, or \`@Index\` definitions in your backend project.
3. **Generate Migration:** Run \`nulweld db:generate <descriptive_name>\` (pass \`--from-db\` if diffing against a live database instead of the snapshot).
4. **Inspect Generated SQL:** Read the generated migration file (\`up()\` and \`down()\`). Verify destructive drops, NOT NULL defaults for existing rows, foreign-key ordering, and index names.
5. **Apply & Verify:** Run \`nulweld db:migrate\`, verify with \`nulweld db:status --json\`, and test rollback on a dev/temp database with \`nulweld db:revert --steps 1\` followed by \`nulweld db:migrate\`.
`;

  files['.agents/skills/nulweld-ui-page/SKILL.md'] = `---
name: nulweld-ui-page
description: >-
  Create or polish a Nulweld frontend page or component in .tsx and .scss using
  @nulweld/ui's 30 Fluent components and @nulweld/styles CSS tokens with full
  Light/Dark theme and SSR hydration support. Use when building UI views.
---

# Build an Idiomatic Nulweld UI Page

1. **Discover Components & Tokens First:** Query MCP tool \`nulweld_ui_tokens\` (or inspect \`node_modules/@nulweld/ui/AGENTS.md\` and \`@nulweld/styles/tokens.css\`) so every component prop and \`var(--...)\` token is verified—never guess token names.
2. **Author in \`.tsx\` + \`.scss\`:**
   - Use \`@Component()\` class components with \`@Signal()\`, \`@Computed()\`, \`@Effect()\`, and \`inject()\`.
   - Compose \`@nulweld/ui\` primitives (\`RcLayout\`, \`RcCard\`, \`RcField\`, \`RcInput\`, \`RcSelect\`, \`RcTable\`, \`RcButton\`, \`RcAlert\`, \`RcDialog\`, \`TOAST_TOKEN\`, \`THEME_TOKEN\`).
   - Use only \`var(--...)\` tokens in \`.scss\`—never hardcoded hex colors—so \`.rc-theme-default\` and \`.rc-theme-dark\` stay consistent.
3. **SSR & Cleanup:** Read initial SSR payloads with \`getSsrState()\`, generate element IDs with \`createId()\`, and tear down timers/SSE/WebSockets in \`onDestroy()\`.
4. **Verify:** Run \`nulweld audit --json\` (checks token compliance and browser boundaries) and \`nulweld test\`.
`;

  files['.agents/skills/nulweld-debug/SKILL.md'] = `---
name: nulweld-debug
description: >-
  Diagnose build, boundary, DI, ORM, SSR hydration, or API errors in a Nulweld
  workspace using structured JSON CLI diagnostics and live /__devtools
  introspection. Use when debugging failing builds, routes, or runtime errors.
---

# Nulweld App Diagnostics Runbook

1. **Workspace & Boundary Health:** Run \`nulweld audit --json\`, \`nulweld lint --json\`, and \`nulweld graph --format json\` (or MCP tools \`nulweld_audit\` and \`nulweld_workspace_graph\`) to catch import boundary leaks, missing aliases, or token violations.
2. **Live Backend Introspection:** While the dev server is running, inspect \`GET http://127.0.0.1:3000/__devtools/api/manifest.json\` (or call MCP tool \`nulweld_live_introspect\`) to verify registered routes, validation schemas, ORM entities/relations, migration status, and DI module wiring.
3. **Database State:** Run \`nulweld db:status --json\` to check for unapplied migrations.
4. **Reproduce With Tests:** Isolate the failure in a targeted \`node --test <file>\` test, fix the root cause, and re-run \`nulweld test\` + \`nulweld audit --json\`.
`;

  if (includeMcp) {
    files['.mcp.json'] =
      JSON.stringify(
        {
          mcpServers: {
            nulweld: {
              command: 'nulweld',
              args: ['mcp'],
            },
          },
        },
        null,
        2,
      ) + '\n';
  }

  if (strictZeroDep) {
    files['.agents/hooks.json'] =
      JSON.stringify(
        {
          'nulweld-zero-dep-guard': {
            PreToolUse: [
              {
                matcher: 'run_command',
                hooks: [
                  {
                    type: 'command',
                    command: 'node ./hooks/guard-zero-deps.mjs',
                    timeout: 5,
                  },
                ],
              },
            ],
          },
        },
        null,
        2,
      ) + '\n';

    files['.agents/hooks/guard-zero-deps.mjs'] = `#!/usr/bin/env node
import fs from 'node:fs';

function emit(obj) {
  process.stdout.write(JSON.stringify(obj) + '\\n');
}

try {
  const raw = fs.readFileSync(0, 'utf8').trim();
  const input = raw ? JSON.parse(raw) : null;
  const cmd = String(input?.toolCall?.args?.CommandLine || '');
  const stripped = cmd.replace(/"(?:\\\\.|[^"])*"|'(?:\\\\.|[^'])*'/g, ' ');
  const blocked = stripped
    .split(/(?:&&|\\|\\||[;\\r\\n|])+/)
    .map((s) => s.trim())
    .some((seg) =>
      /^(?:npm|pnpm|yarn|bun)(?:\\.cmd)?\\s+(?:i|install|ci|add|dlx)\\b/i.test(seg) ||
      /^npx(?:\\.cmd)?\\b/i.test(seg),
    );
  if (blocked) {
    emit({
      decision: 'deny',
      reason: 'Strict zero-dependency mode is enabled. Use built-in @nulweld/* APIs or "nulweld add <source> --as <specifier>" instead of npm install/npx.',
    });
  } else {
    emit({ decision: 'allow' });
  }
} catch {
  emit({ decision: 'allow' });
}
`;
  }

  return files;
}

function inferPresetAndRender(workspace) {
  const apps = workspace.projectList.filter((p) => p.projectType === 'application');
  const hasBrowser = apps.some((p) => p.runtime === 'browser');
  const hasNode = apps.some((p) => p.runtime === 'node');
  let preset = 'empty';
  if (hasBrowser && hasNode) preset = 'fullstack';
  else if (hasBrowser) preset = 'frontend';
  else if (hasNode) preset = 'backend';

  const hasSsr = apps.some((p) => Boolean(p.ssr));
  const renderMode = preset === 'fullstack' ? (hasSsr ? 'ssr' : 'spa') : preset === 'backend' ? 'api-only' : 'spa';
  return { preset, renderMode };
}

/**
 * Adds or synchronizes consumer AI context (`AGENTS.md`, `.agents/`, `.mcp.json`)
 * inside an existing Nulweld workspace without clobbering user files unless `force: true`.
 */
export function initConsumerAi({
  dir = process.cwd(),
  force = false,
  includeMcp = true,
  strictZeroDep = false,
  silent = false,
} = {}) {
  const targetDir = path.resolve(process.cwd(), dir);
  const detectedRoot = findWorkspaceRoot(targetDir);
  const effectiveRoot = isPathInside(detectedRoot, targetDir) ? detectedRoot : targetDir;
  const workspace = loadWorkspace(targetDir, { rootDir: effectiveRoot });
  const rootDir = workspace.rootDir || effectiveRoot;

  let rootStat = null;
  try {
    rootStat = fs.lstatSync(rootDir);
  } catch {}
  if (rootStat) {
    if (rootStat.isSymbolicLink()) {
      throw new Error(`Refusing to initialize AI context inside symlinked directory "${rootDir}".`);
    }
    if (!rootStat.isDirectory()) {
      throw new Error(`Target path "${rootDir}" is not a directory.`);
    }
  }

  let pkgName = path.basename(rootDir);
  const pkgPath = path.join(rootDir, 'package.json');
  if (fs.existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
      if (typeof pkg?.name === 'string' && pkg.name.trim()) {
        pkgName = pkg.name.trim();
      }
    } catch {}
  }

  const { preset, renderMode } = inferPresetAndRender(workspace);
  const projects = workspace.projectList.map((p) => ({
    name: p.name,
    projectType: p.projectType,
    runtime: p.runtime,
    rootRel: p.rootRel,
    importPath: p.importPath || null,
  }));

  const fileMap = buildConsumerAiFiles({
    pkgName,
    scope: workspace.scope || 'workspace',
    preset,
    renderMode,
    projects,
    includeMcp,
    strictZeroDep,
  });

  // Pre-validate every target path before writing anything
  const plan = [];
  for (const [relPosix, content] of Object.entries(fileMap)) {
    const diskPath = assertSafeTarget(rootDir, relPosix);
    plan.push({ relPosix: toPosix(relPosix), diskPath, content });
  }

  const written = [];
  const skipped = [];
  for (const item of plan) {
    if (fs.existsSync(item.diskPath) && !force) {
      skipped.push(item.relPosix);
      continue;
    }
    fs.mkdirSync(path.dirname(item.diskPath), { recursive: true });
    fs.writeFileSync(item.diskPath, item.content, 'utf8');
    written.push(item.relPosix);
  }

  written.sort();
  skipped.sort();

  if (!silent) {
    const c = createStyler();
    const lines = [
      '',
      `  ${c.green(GLYPHS.ok)} ${c.bold(force ? 'Synchronized Nulweld AI Agent Context' : 'Initialized Nulweld AI Agent Context')}`,
      '',
      `  ${c.dim('Workspace'.padEnd(11))} ${c.white(rootDir)}`,
      `  ${c.dim('Written'.padEnd(11))} ${c.green(String(written.length))} file${written.length === 1 ? '' : 's'}`,
      ...(skipped.length > 0
        ? [`  ${c.dim('Skipped'.padEnd(11))} ${c.yellow(String(skipped.length))} existing (pass --force or "nulweld ai sync" to overwrite)`]
        : []),
      `  ${c.dim('MCP'.padEnd(11))} ${includeMcp ? c.cyan('.mcp.json -> nulweld mcp') : c.dim('disabled')}`,
      '',
    ];
    console.log('\n' + formatCard({ title: `NULWELD v${getNulweldVersion()}`, subtitle: 'ai', lines }) + '\n');
  }

  return {
    rootDir,
    preset,
    renderMode,
    written,
    skipped,
  };
}
