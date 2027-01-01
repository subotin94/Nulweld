/**
 * Workspace code generators (`nulweld generate` / `nulweld g`) for `app` and `lib`.
 * Also exposes shared file-map builders used by `init.mjs` so initialized workspaces
 * and generated apps/libs follow identical conventions and pass `audit` + `test` + `build`.
 * Zero external dependencies.
 */

import fs from 'node:fs';
import path from 'node:path';
import { escapeHtmlAttr } from './html.mjs';
import { loadWorkspace, sameDiskPath } from './workspace.mjs';
import {
  GLYPHS,
  createStyler,
  formatRailEnd,
  formatRailLine,
  formatRailStart,
} from './terminal.mjs';
import { findWorkspaceRoot, isPathInside, toPosix, validateSafeDiskPath } from './utils.mjs';

export const VALID_GENERATORS = Object.freeze(['app', 'lib', 'resource']);
export const VALID_APP_TYPES = Object.freeze(['frontend', 'backend', 'fullstack']);
export const VALID_LIB_RUNTIMES = Object.freeze(['isomorphic', 'browser', 'node']);
export const VALID_RENDER_MODES = Object.freeze(['ssr', 'spa', 'api-only']);
const SAFE_IMPORT_PATH_RE = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/i;
const FORBIDDEN_IMPORT_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function validateImportPath(raw) {
  const cleaned = typeof raw === 'string' ? raw.trim() : '';
  if (!cleaned || FORBIDDEN_IMPORT_KEYS.has(cleaned) || !SAFE_IMPORT_PATH_RE.test(cleaned)) {
    throw new Error(
      `Invalid --import-path "${raw}". Expected a clean bare specifier like "@scope/my-lib" or "my-lib".`
    );
  }
  if (cleaned.toLowerCase().startsWith('@nulweld/')) {
    throw new Error(`Invalid --import-path "${cleaned}": the "@nulweld/*" scope is reserved for official framework packages.`);
  }
  return cleaned;
}

export const BASE_BROWSER_IMPORTS = Object.freeze({
  '@nulweld/web': '/packages/core/index.js',
  '@nulweld/router': '/packages/router/index.js',
  '@nulweld/i18n': '/packages/i18n/index.js',
  '@nulweld/http': '/packages/http/index.js',
  '@nulweld/schema': '/packages/schema/index.js',
  '@nulweld/components': '/packages/components/index.js',
  '@nulweld/styles/': '/packages/styles/',
});

export function sanitizeProjectName(rawName, { fallback = 'app', strict = false } = {}) {
  const input = typeof rawName === 'string' ? rawName.trim() : '';
  if (!input) {
    if (strict) throw new Error('Invalid project name: cannot be empty.');
    return fallback;
  }
  if (FORBIDDEN_IMPORT_KEYS.has(input.toLowerCase())) {
    if (strict) {
      throw new Error(`Invalid project name "${rawName}": reserved JavaScript prototype key is not allowed.`);
    }
    return fallback;
  }
  const cleaned = input
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^-+|-+$/g, '');
  if (!cleaned || FORBIDDEN_IMPORT_KEYS.has(cleaned)) {
    if (strict) {
      throw new Error(
        FORBIDDEN_IMPORT_KEYS.has(cleaned)
          ? `Invalid project name "${rawName}": reserved JavaScript prototype key is not allowed.`
          : `Invalid project name "${rawName}": must contain alphanumeric characters.`
      );
    }
    return fallback;
  }
  return cleaned;
}

export function buildImportMapJson(extraImports = {}) {
  return JSON.stringify({ imports: { ...BASE_BROWSER_IMPORTS, ...extraImports } }, null, 4)
    .split('\n')
    .map((line) => `  ${line}`)
    .join('\n');
}

/**
 * Generates file map for a frontend browser app under `apps/<appName>/`.
 */
export function buildFrontendAppFiles({
  appName,
  appsDir = 'apps',
  distDir = 'dist',
  scopeTag = null,
  port = 4200,
  title = null,
}) {
  const safeTitle = escapeHtmlAttr(title || appName);
  const rootRel = `${appsDir}/${appName}`;
  const outRel = `${distDir}/${rootRel}`;
  const tagScope = scopeTag || appName;

  const projectJson = {
    name: appName,
    projectType: 'application',
    runtime: 'browser',
    sourceRoot: rootRel,
    tags: ['type:app', 'runtime:browser', `scope:${tagScope}`],
    targets: {
      dev: {
        executor: 'nulweld:dev',
        options: { port },
      },
      build: {
        executor: 'nulweld:build',
        options: { out: outRel },
        outputs: [outRel],
      },
      test: { executor: 'nulweld:test' },
      lint: { executor: 'nulweld:lint' },
      audit: { executor: 'nulweld:audit' },
    },
  };

  const indexHtml = `<!DOCTYPE html>
<html lang="en" class="nc-theme-default">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${safeTitle} — Nulweld</title>
  <link rel="icon" type="image/svg+xml" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 512 512'%3E%3Crect width='512' height='512' rx='96' fill='%235BA3E6'/%3E%3Cg transform='translate(96 96) scale(7.2727)'%3E%3Cpath d='M2 8.8L12.2 24V43H2V8.8Z' fill='%23ffffff'/%3E%3Cpath d='M2 1H13.8L42 43H30.2L2 1Z' fill='%23ffffff'/%3E%3Cpath d='M31.8 1H42V35.2L31.8 20V1Z' fill='%23ffffff'/%3E%3C/g%3E%3C/svg%3E">
  <script type="importmap">
${buildImportMapJson()}
  </script>
  <link rel="stylesheet" href="/packages/styles/nulweld-styles.css">
  <link rel="stylesheet" href="/styles.scss">
</head>
<body>
  <div id="app"></div>
  <script type="module" src="/app.tsx"></script>
</body>
</html>
`;

  const stylesScss = `$container-max: 880px;

* {
  box-sizing: border-box;
}

body {
  margin: 0;
  font-family: var(--font-family-primary);
  background: var(--background-basic-color-2);
  color: var(--text-basic-color);
  line-height: var(--line-height-md);
}

.app-shell {
  min-height: 100vh;
  display: flex;
  flex-direction: column;
}

.app-main {
  width: 100%;
  max-width: $container-max;
  margin: 0 auto;
  padding: var(--spacing-xl) var(--spacing-lg);
  display: grid;
  gap: var(--spacing-lg);
}

.hero-header {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: var(--spacing-md);

  h1 {
    margin: 0;
    font-size: var(--font-size-2xl);
    font-weight: var(--font-weight-semibold);
  }

  p {
    margin: var(--spacing-xs) 0 0;
    color: var(--text-hint-color);
    font-size: var(--font-size-sm);
  }
}

.counter-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--spacing-md);
  margin-top: var(--spacing-md);
}

.stat-pill {
  display: inline-flex;
  align-items: center;
  gap: var(--spacing-sm);
  padding: var(--spacing-sm) var(--spacing-md);
  border-radius: var(--radius-lg);
  border: 1px solid var(--border-basic-color);
  background: var(--background-basic-color-2);
  font-size: var(--font-size-sm);
  color: var(--text-basic-color);
}
`;

  const appTsx = `import { Component, Computed, Signal, createApp, inject } from '@nulweld/web';
import {
  NcBadge,
  NcButton,
  NcCard,
  NcField,
  NcInput,
  NcLayout,
  NcNavbar,
  NcNavbarActions,
  NcNavbarBrand,
  NcNavbarSpacer,
  NcToastHost,
  THEME_TOKEN,
  TOAST_TOKEN,
  nulweldComponents,
} from '@nulweld/components';

function readValue(ev: unknown): string {
  if (typeof ev === 'string') return ev;
  const target = (ev as { target?: { value?: string } } | null)?.target;
  return target?.value ?? '';
}

@Component()
export class App extends Component {
  private readonly themeSvc = inject(THEME_TOKEN);
  private readonly toast = inject(TOAST_TOKEN);

  @Signal() count = 1;
  @Signal() greetingName = 'Nulweld';

  @Computed()
  get doubled(): number {
    return this.count * 2;
  }

  render() {
    const { theme, toggleTheme } = this.themeSvc;

    return (
      <NcLayout class="app-shell">
        <NcNavbar>
          <NcNavbarBrand>
            <strong>${appName}</strong>
          </NcNavbarBrand>
          <NcNavbarSpacer />
          <NcNavbarActions>
            <NcBadge status="primary">Zero-Dep</NcBadge>
            <NcButton variant="ghost" size="sm" onClick={() => toggleTheme()}>
              {theme.value === 'dark' ? 'Light Theme' : 'Dark Theme'}
            </NcButton>
          </NcNavbarActions>
        </NcNavbar>

        <main class="app-main">
          <div class="hero-header">
            <div>
              <h1>Hello, {this.greetingName || 'Developer'}</h1>
              <p>Native .tsx, .scss, fine-grained Signals, and Fluent UI with zero dependencies.</p>
            </div>
            <NcBadge status="success">Theme: {theme.value}</NcBadge>
          </div>

          <NcCard title="Interactive Signals Counter">
            <p>Edit the greeting or increment the signal counter to observe instant fine-grained updates.</p>

            <NcField label="Greeting Name">
              <NcInput
                value={this.greetingName}
                placeholder="Enter your name"
                onInput={(ev: unknown) => {
                  this.greetingName = readValue(ev);
                }}
              />
            </NcField>

            <div class="counter-row">
              <span class="stat-pill">
                Count: <strong>{this.count}</strong>
              </span>
              <span class="stat-pill">
                Doubled: <strong>{this.doubled}</strong>
              </span>
              <NcButton
                status="primary"
                onClick={() => {
                  this.count += 1;
                  this.toast.show({
                    message: \`Count updated to \${this.count}\`,
                    status: 'success',
                  });
                }}
              >
                Increment
              </NcButton>
              <NcButton
                variant="outline"
                onClick={() => {
                  this.count = 0;
                }}
              >
                Reset
              </NcButton>
            </div>
          </NcCard>
        </main>

        <NcToastHost />
      </NcLayout>
    );
  }
}

if (typeof document !== 'undefined') {
  const mountEl = document.querySelector('#app');
  if (mountEl) {
    createApp(App)
      .use(nulweldComponents({ theme: 'default' }))
      .mount(mountEl);
  }
}
`;

  const testTs = `import test from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '@nulweld/web';
import { nulweldComponents } from '@nulweld/components';
import { App } from './app.tsx';

test('${appName}: renders root component via SSR', () => {
  const html = createApp(App).use(nulweldComponents({ theme: 'default' })).renderToString();
  assert.ok(html.includes('Hello, Nulweld'));
  assert.ok(html.includes('Interactive Signals Counter'));
});
`;

  return {
    [`${rootRel}/project.json`]: JSON.stringify(projectJson, null, 2) + '\n',
    [`${rootRel}/index.html`]: indexHtml,
    [`${rootRel}/styles.scss`]: stylesScss,
    [`${rootRel}/app.tsx`]: appTsx,
    [`${rootRel}/${appName}.test.ts`]: testTs,
  };
}

/**
 * Generates file map for an isomorphic shared DTO/schema library under `libs/<libName>/`.
 */
export function buildSharedTasksLibFiles({
  libName,
  libsDir = 'libs',
  importPath,
  scopeTag = 'shared',
}) {
  const rootRel = `${libsDir}/${libName}`;
  const projectJson = {
    name: libName,
    projectType: 'library',
    runtime: 'isomorphic',
    sourceRoot: rootRel,
    entry: `${rootRel}/index.ts`,
    importPath,
    tags: ['type:lib', 'runtime:isomorphic', `scope:${scopeTag}`],
    targets: {
      test: { executor: 'nulweld:test' },
      lint: { executor: 'nulweld:lint' },
      audit: { executor: 'nulweld:audit' },
    },
  };

  const indexTs = `import {
  IsBoolean,
  IsOptional,
  IsString,
  MaxLength,
  MinLength,
  Trim,
  s,
} from '@nulweld/schema';

export interface TaskRecord {
  id: string;
  title: string;
  completed: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface CreateTaskInput {
  title: string;
}

export interface UpdateTaskInput {
  title?: string;
  completed?: boolean;
}

export class CreateTaskDto {
  @Trim()
  @IsString()
  @MinLength(2)
  @MaxLength(160)
  title!: string;
}

export class UpdateTaskDto {
  @IsOptional()
  @Trim()
  @IsString()
  @MinLength(2)
  @MaxLength(160)
  title?: string;

  @IsOptional()
  @IsBoolean()
  completed?: boolean;
}

export const CreateTaskSchema = s.object({
  title: s.string().trim().min(2, 'Task title must be at least 2 characters').max(160),
});

export const UpdateTaskSchema = s.object({
  title: s.string().trim().min(2).max(160).optional(),
  completed: s.boolean().optional(),
});
`;

  const testTs = `import test from 'node:test';
import assert from 'node:assert/strict';
import { CreateTaskSchema, UpdateTaskSchema } from './index.ts';

test('${libName}: validates CreateTaskSchema and UpdateTaskSchema', () => {
  const ok = CreateTaskSchema.safeParse({ title: '  Build Nulweld Workspace  ' });
  assert.equal(ok.ok, true);
  if (ok.ok) {
    assert.equal(ok.data.title, 'Build Nulweld Workspace');
  }

  const bad = CreateTaskSchema.safeParse({ title: 'x' });
  assert.equal(bad.ok, false);

  const patch = UpdateTaskSchema.safeParse({ completed: true });
  assert.equal(patch.ok, true);
});
`;

  return {
    [`${rootRel}/project.json`]: JSON.stringify(projectJson, null, 2) + '\n',
    [`${rootRel}/index.ts`]: indexTs,
    [`${rootRel}/index.test.ts`]: testTs,
  };
}

/**
 * Generates file map for a generic library under `libs/<libName>/` (`isomorphic`, `browser`, or `node`).
 */
export function buildLibraryFiles({
  libName,
  libsDir = 'libs',
  runtime = 'isomorphic',
  importPath,
  scopeTag = 'shared',
}) {
  const rootRel = `${libsDir}/${libName}`;
  const projectJson = {
    name: libName,
    projectType: 'library',
    runtime,
    sourceRoot: rootRel,
    entry: `${rootRel}/index.ts`,
    importPath,
    tags: ['type:lib', `runtime:${runtime}`, `scope:${scopeTag}`],
    targets: {
      test: { executor: 'nulweld:test' },
      lint: { executor: 'nulweld:lint' },
      audit: { executor: 'nulweld:audit' },
    },
  };

  let indexTs;
  let testTs;

  if (runtime === 'browser') {
    indexTs = `import { signal, computed } from '@nulweld/web';

export function createCounterStore(initial = 0) {
  const count = signal(initial);
  const doubled = computed(() => count.value * 2);
  return {
    count,
    doubled,
    increment(step = 1) {
      count.value += step;
    },
    reset() {
      count.value = initial;
    },
  };
}
`;
    testTs = `import test from 'node:test';
import assert from 'node:assert/strict';
import { createCounterStore } from './index.ts';

test('${libName}: reactive browser store updates computed values', () => {
  const store = createCounterStore(2);
  assert.equal(store.doubled.value, 4);
  store.increment(3);
  assert.equal(store.count.value, 5);
  assert.equal(store.doubled.value, 10);
});
`;
  } else if (runtime === 'node') {
    indexTs = `import crypto from 'node:crypto';
import { Injectable } from '@nulweld/server';

@Injectable()
export class TokenGeneratorService {
  createId(prefix = 'id'): string {
    return \`\${prefix}_\${crypto.randomBytes(8).toString('hex')}\`;
  }
}
`;
    testTs = `import test from 'node:test';
import assert from 'node:assert/strict';
import { TokenGeneratorService } from './index.ts';

test('${libName}: generates prefixed unique IDs', () => {
  const svc = new TokenGeneratorService();
  const id = svc.createId('job');
  assert.ok(id.startsWith('job_'));
  assert.equal(id.length, 20);
});
`;
  } else {
    indexTs = `import { s } from '@nulweld/schema';

export const NonEmptyLabelSchema = s.string().trim().min(1).max(120);

export function formatDisplayName(value: string): string {
  return value.trim().replace(/\\s+/g, ' ');
}
`;
    testTs = `import test from 'node:test';
import assert from 'node:assert/strict';
import { NonEmptyLabelSchema, formatDisplayName } from './index.ts';

test('${libName}: isomorphic schema and formatter work cleanly', () => {
  const parsed = NonEmptyLabelSchema.safeParse('  Hello   World  ');
  assert.equal(parsed.ok, true);
  assert.equal(formatDisplayName('  Hello   World  '), 'Hello World');
});
`;
  }

  return {
    [`${rootRel}/project.json`]: JSON.stringify(projectJson, null, 2) + '\n',
    [`${rootRel}/index.ts`]: indexTs,
    [`${rootRel}/index.test.ts`]: testTs,
  };
}

/**
 * Generates file map for a standalone OR full-stack-linked Node 24 backend app under `apps/<apiName>/`.
 */
export function buildBackendAppFiles({
  apiName,
  appsDir = 'apps',
  distDir = 'dist',
  scopeTag = null,
  port = 3000,
  renderMode = 'api-only',
  clientProjectName = null,
  sharedImportPath = null,
}) {
  const rootRel = `${appsDir}/${apiName}`;
  const outRel = `${distDir}/${rootRel}`;
  const tagScope = scopeTag || apiName;
  const isSsr = renderMode === 'ssr' && Boolean(clientProjectName);
  const isSpa = renderMode === 'spa' && Boolean(clientProjectName);

  const projectJson = {
    name: apiName,
    projectType: 'application',
    runtime: 'node',
    sourceRoot: rootRel,
    tags: ['type:app', 'runtime:node', `scope:${tagScope}`],
    ...(isSsr
      ? {
          ssr: {
            project: clientProjectName,
            entry: `${appsDir}/${clientProjectName}/app.tsx`,
          },
        }
      : {}),
    targets: {
      dev: {
        executor: 'nulweld:server',
        options: { entry: `${rootRel}/main.ts`, port, watch: true },
      },
      build: {
        executor: 'nulweld:build-server',
        options: {
          entry: `${rootRel}/main.ts`,
          ...(clientProjectName && renderMode !== 'api-only' ? { clientProject: clientProjectName } : {}),
          out: outRel,
        },
        outputs: [outRel],
      },
      test: { executor: 'nulweld:test' },
      lint: { executor: 'nulweld:lint' },
      audit: { executor: 'nulweld:audit' },
    },
  };

  const dtoDecl = sharedImportPath
    ? `import { CreateTaskDto, UpdateTaskDto } from '${sharedImportPath}';\n`
    : `import { IsBoolean, IsOptional, IsString, MaxLength, MinLength, Trim } from '@nulweld/schema';

export class CreateTaskDto {
  @Trim()
  @IsString()
  @MinLength(2)
  @MaxLength(160)
  title!: string;
}

export class UpdateTaskDto {
  @IsOptional()
  @Trim()
  @IsString()
  @MinLength(2)
  @MaxLength(160)
  title?: string;

  @IsOptional()
  @IsBoolean()
  completed?: boolean;
}
`;

  const entitiesTs = `import {
  Column,
  CreateDateColumn,
  Entity,
  PrimaryGeneratedColumn,
  UpdateDateColumn,
} from '@nulweld/orm';

@Entity({ name: 'Task', table: 'tasks' })
export class TaskEntity {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column('varchar', { length: 160, nullable: false })
  title!: string;

  @Column({ type: 'boolean', default: false })
  completed!: boolean;

  @CreateDateColumn()
  createdAt!: Date;

  @UpdateDateColumn()
  updatedAt!: Date;
}
`;

  const serverImportsExtra = isSsr
    ? `import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApp } from '@nulweld/web';
import { nulweldComponents } from '@nulweld/components';
`
    : isSpa
      ? `import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
`
      : '';

  const ssrWebImport = isSsr ? `import { FullstackApp } from '../${clientProjectName}/app.tsx';\n` : '';
  const webAppServerImport = isSsr || isSpa ? '  WebAppModule,\n' : '';

  const webHostingBlock = isSsr
    ? `  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  const defaultWebRoot =
    opts.webRoot ??
    process.env.NULWELD_WEB_DIR ??
    (fs.existsSync(path.resolve(__dirname, '../client/index.html'))
      ? path.resolve(__dirname, '../client')
      : path.resolve(__dirname, '../${clientProjectName}'));
`
    : isSpa
      ? `  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  const defaultWebRoot =
    opts.webRoot ??
    (fs.existsSync(path.resolve(__dirname, '../client/index.html'))
      ? path.resolve(__dirname, '../client')
      : null);
`
      : '';

  const webAppModuleImportEntry = isSsr
    ? `      WebAppModule.forRootAsync({
        imports: [TasksModule],
        inject: [TasksService],
        useFactory: (tasksService: TasksService) => ({
          mode: 'ssr',
          root: defaultWebRoot,
          templatePath: path.join(defaultWebRoot, 'index.html'),
          render: async (ctx) => {
            const initialTasks = await tasksService.list();
            const serialized = initialTasks.map((t) => ({
              id: t.id,
              title: t.title,
              completed: Boolean(t.completed),
              createdAt: String(t.createdAt),
              updatedAt: String(t.updatedAt),
            }));
            const state = { tasks: serialized, initialPath: ctx.pathname };
            const html = createApp(FullstackApp)
              .use(nulweldComponents({ theme: 'default' }))
              .renderToString({ ssrState: state });
            return { html, state };
          },
        }),
      }),`
    : isSpa
      ? `      ...(defaultWebRoot
        ? [
            WebAppModule.forRoot({
              mode: 'spa',
              root: defaultWebRoot,
              prefix: '/',
              index: 'index.html',
            }),
          ]
        : []),`
      : '';

  const appModuleTs = `${serverImportsExtra}import { DevToolsModule } from '@nulweld/devtools';
import { eq, getRepositoryToken, type Repository } from '@nulweld/orm';
import {
  Body,
  Controller,
  Delete,
  Get,
  HealthModule,
  isProductionEnv,
  HttpCode,
  Inject,
  Injectable,
  Module,
  NotFoundException,
  OrmModule,
  Param,
  Patch,
  Post,
${webAppServerImport}  bodyParser,
  createServer,
  securityHeaders,
  type OnApplicationBootstrap,
  type OnApplicationShutdown,
  type OnModuleInit,
} from '@nulweld/server';
${dtoDecl}import { TaskEntity } from './entities.ts';
${ssrWebImport}
@Injectable()
export class TasksService implements OnModuleInit, OnApplicationBootstrap, OnApplicationShutdown {
  constructor(
    @Inject(getRepositoryToken(TaskEntity))
    private readonly tasksRepo: Repository<TaskEntity>,
  ) {}

  onModuleInit(): void {}

  onApplicationBootstrap(): void {}

  onApplicationShutdown(_signal?: string): void {}

  async list(): Promise<TaskEntity[]> {
    return this.tasksRepo.find({
      order: { createdAt: 'DESC' },
    });
  }

  async create(input: CreateTaskDto): Promise<TaskEntity> {
    return this.tasksRepo.save({
      title: input.title,
      completed: false,
    });
  }

  async update(id: string, input: UpdateTaskDto): Promise<TaskEntity> {
    const existing = await this.tasksRepo.findOneBy({ id: eq(id) });
    if (!existing) {
      throw new NotFoundException(\`Task "\${id}" not found\`);
    }
    return this.tasksRepo.save({
      ...existing,
      title: input.title !== undefined ? input.title : existing.title,
      completed: input.completed !== undefined ? input.completed : existing.completed,
    });
  }

  async remove(id: string): Promise<{ deleted: true; id: string }> {
    const existing = await this.tasksRepo.findOneBy({ id: eq(id) });
    if (!existing) {
      throw new NotFoundException(\`Task "\${id}" not found\`);
    }
    await this.tasksRepo.delete({ id: eq(id) });
    return { deleted: true, id };
  }
}

@Controller('/api/tasks')
export class TasksController {
  constructor(private readonly tasks: TasksService) {}

  @Get('/')
  list() {
    return this.tasks.list();
  }

  @Post('/')
  @HttpCode(201)
  create(@Body(CreateTaskDto) body: CreateTaskDto) {
    return this.tasks.create(body);
  }

  @Patch('/:id')
  update(@Param('id') id: string, @Body(UpdateTaskDto) body: UpdateTaskDto) {
    return this.tasks.update(id, body);
  }

  @Delete('/:id')
  remove(@Param('id') id: string) {
    return this.tasks.remove(id);
  }
}

export interface CreateAppOptions {
  database?: string;
  synchronize?: boolean;
  devToolsEnabled?: boolean;
  accessLog?: boolean;
  shutdownHooks?: boolean;
  webRoot?: string;
}

export async function createFullstackApp(opts: CreateAppOptions = {}) {
  // Fail closed: anything but an explicit development/dev/test/testing/local NODE_ENV is production.
  const isProd = isProductionEnv();
${webHostingBlock}
  @Module({
    name: 'TasksModule',
    imports: [OrmModule.forFeature([TaskEntity])],
    controllers: [TasksController],
    providers: [TasksService],
    exports: [TasksService],
  })
  class TasksModule {}

  @Module({
    name: 'AppModule',
    imports: [
      OrmModule.forRoot({
        type: 'sqlite',
        database: opts.database ?? ':memory:',
        entities: [TaskEntity],
        synchronize: opts.synchronize ?? !isProd,
      }),
      TasksModule,
      HealthModule.forRoot({ path: '/health' }),
      DevToolsModule.forRoot({
        path: '/__devtools',
        enabled: opts.devToolsEnabled ?? !isProd,
        title: '${apiName} DevTools',
      }),
${webAppModuleImportEntry}
    ],
  })
  class AppModule {}

  const app = await createServer(AppModule, {
    accessLog: opts.accessLog ?? true,
    shutdownHooks: opts.shutdownHooks ?? true,
    autoInit: false,
  });

  app.use(securityHeaders({ frameOptions: 'SAMEORIGIN' }));
  app.use(bodyParser({ maxJsonBytes: 1_048_576 }));

  await app.init();
  return app;
}
`;

  const mainTs = `import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { isProductionEnv } from '@nulweld/server';
import { createFullstackApp } from './app.module.ts';

export async function bootstrap() {
  const isProd = isProductionEnv();
  const port = Number(process.env.PORT ?? ${port});
  const host = String(process.env.HOST || '127.0.0.1');
  const database = process.env.DATABASE_PATH || ':memory:';

  const app = await createFullstackApp({ database });
  const info = await app.listen({ port, host });
  const displayHost = host.includes(':') && !host.startsWith('[') ? \`[\${host}]\` : host;
  const baseUrl = \`http://\${displayHost}:\${info.port}\`;

  if (process.env.NULWELD_MANAGED_BY_DEV !== '1') {
    app.logger.banner(
      '${apiName} API Ready',
      [
        { label: 'API Tasks', value: \`\${baseUrl}/api/tasks\`, accent: 'cyan' },
        ...(!isProd
          ? [{ label: 'DevTools UI', value: \`\${baseUrl}/__devtools\`, accent: 'cyan' as const }]
          : []),
        { label: 'Health', value: \`\${baseUrl}/health/live\`, accent: 'green' },
      ],
      { subtitle: isProd ? 'production' : 'development' },
    );
  }

  return { app, info };
}

const isMain =
  Boolean(process.argv[1]) &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isMain) {
  bootstrap().catch((err) => {
    console.error('[server] Failed to start:', err);
    process.exit(1);
  });
}
`;

  const testTs = `import test from 'node:test';
import assert from 'node:assert/strict';
import { createFullstackApp } from './app.module.ts';

test('${apiName}: CRUD /api/tasks works over socketless fetch', async () => {
  const app = await createFullstackApp({ database: ':memory:', accessLog: false, shutdownHooks: false });
  try {
    const createRes = await app.fetch('/api/tasks', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Verify workspace API' }),
    });
    assert.equal(createRes.status, 201);
    const created = await createRes.json();
    assert.equal(created.title, 'Verify workspace API');

    const listRes = await app.fetch('/api/tasks');
    assert.equal(listRes.status, 200);
    const list = await listRes.json();
    assert.equal(list.length, 1);
  } finally {
    await app.close();
  }
});
`;

  return {
    [`${rootRel}/project.json`]: JSON.stringify(projectJson, null, 2) + '\n',
    [`${rootRel}/entities.ts`]: entitiesTs,
    [`${rootRel}/app.module.ts`]: appModuleTs,
    [`${rootRel}/main.ts`]: mainTs,
    [`${rootRel}/${apiName}.test.ts`]: testTs,
  };
}

/**
 * Generates file map for a full-stack web client under `apps/<webName>/` consuming `sharedImportPath`.
 */
export function buildFullstackWebAppFiles({
  webName,
  apiName,
  sharedImportPath,
  appsDir = 'apps',
  distDir = 'dist',
  scopeTag = null,
  port = 4200,
  apiPort = 3000,
  renderMode = 'spa',
}) {
  const safeTitle = escapeHtmlAttr(webName);
  const rootRel = `${appsDir}/${webName}`;
  const outRel = `${distDir}/${rootRel}`;
  const tagScope = scopeTag || webName;
  const isSsr = renderMode === 'ssr';

  const projectJson = {
    name: webName,
    projectType: 'application',
    runtime: 'browser',
    sourceRoot: rootRel,
    tags: ['type:app', 'runtime:browser', `scope:${tagScope}`],
    targets: {
      dev: {
        executor: 'nulweld:dev',
        options: {
          port,
          apiProject: apiName,
          apiPort,
          ...(isSsr ? { ssr: true } : {}),
        },
      },
      build: {
        executor: 'nulweld:build',
        options: { out: outRel },
        outputs: [outRel],
      },
      test: { executor: 'nulweld:test' },
      lint: { executor: 'nulweld:lint' },
      audit: { executor: 'nulweld:audit' },
    },
  };

  const indexHtml = `<!DOCTYPE html>
<html lang="en" class="nc-theme-default">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${safeTitle} — Nulweld Full-Stack</title>
  <link rel="icon" type="image/svg+xml" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 512 512'%3E%3Crect width='512' height='512' rx='96' fill='%235BA3E6'/%3E%3Cg transform='translate(96 96) scale(7.2727)'%3E%3Cpath d='M2 8.8L12.2 24V43H2V8.8Z' fill='%23ffffff'/%3E%3Cpath d='M2 1H13.8L42 43H30.2L2 1Z' fill='%23ffffff'/%3E%3Cpath d='M31.8 1H42V35.2L31.8 20V1Z' fill='%23ffffff'/%3E%3C/g%3E%3C/svg%3E">
  <script type="importmap">
${buildImportMapJson()}
  </script>
  <link rel="stylesheet" href="/packages/styles/nulweld-styles.css">
  <link rel="stylesheet" href="/styles.scss">
</head>
<body>
  <div id="app"></div>
  <script type="module" src="/app.tsx"></script>
</body>
</html>
`;

  const stylesScss = `$container-max: 960px;

* {
  box-sizing: border-box;
}

body {
  margin: 0;
  font-family: var(--font-family-primary);
  background: var(--background-basic-color-2);
  color: var(--text-basic-color);
  line-height: var(--line-height-md);
}

.fs-shell {
  min-height: 100vh;
  display: flex;
  flex-direction: column;
}

.fs-main {
  width: 100%;
  max-width: $container-max;
  margin: 0 auto;
  padding: var(--spacing-xl) var(--spacing-lg);
  display: grid;
  gap: var(--spacing-lg);
}

.fs-form {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-end;
  gap: var(--spacing-md);

  .fs-form-input {
    flex: 1 1 260px;
  }
}

.fs-task-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: grid;
  gap: var(--spacing-sm);
}

.fs-task-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--spacing-md);
  padding: var(--spacing-sm) var(--spacing-md);
  border-radius: var(--radius-md);
  border: 1px solid var(--border-basic-color);
  background: var(--background-basic-color-1);

  &.is-done .fs-task-title {
    text-decoration: line-through;
    color: var(--text-hint-color);
  }
}

.fs-empty {
  color: var(--text-hint-color);
  font-size: var(--font-size-sm);
  margin: 0;
}
`;

  const appTsx = `import {
  Component,
  Computed,
  Signal,
  createApp,
  getSsrState,
  inject,
} from '@nulweld/web';
import { createTypedClient, HttpError } from '@nulweld/http';
import {
  NcAlert,
  NcBadge,
  NcButton,
  NcCard,
  NcCheckbox,
  NcField,
  NcInput,
  NcLayout,
  NcNavbar,
  NcNavbarActions,
  NcNavbarBrand,
  NcNavbarSpacer,
  NcSpinner,
  NcToastHost,
  THEME_TOKEN,
  TOAST_TOKEN,
  nulweldComponents,
} from '@nulweld/components';
import {
  CreateTaskSchema,
  type CreateTaskInput,
  type TaskRecord,
  type UpdateTaskInput,
} from '${sharedImportPath}';

interface AppRoutes {
  tasks: {
    list: { method: 'GET'; path: '/tasks'; response: TaskRecord[] };
    create: { method: 'POST'; path: '/tasks'; body: CreateTaskInput; response: TaskRecord };
    update: { method: 'PATCH'; path: '/tasks/:id'; params: { id: string }; body: UpdateTaskInput; response: TaskRecord };
    remove: { method: 'DELETE'; path: '/tasks/:id'; params: { id: string }; response: { deleted: true; id: string } };
  };
}

const api = createTypedClient<AppRoutes>({
  baseUrl: '/api',
  routes: {
    tasks: {
      list: { method: 'GET', path: '/tasks' },
      create: { method: 'POST', path: '/tasks' },
      update: { method: 'PATCH', path: '/tasks/:id' },
      remove: { method: 'DELETE', path: '/tasks/:id' },
    },
  },
});

function readValue(ev: unknown): string {
  if (typeof ev === 'string') return ev;
  const target = (ev as { target?: { value?: string } } | null)?.target;
  return target?.value ?? '';
}

@Component()
export class FullstackApp extends Component {
  private readonly themeSvc = inject(THEME_TOKEN);
  private readonly toast = inject(TOAST_TOKEN);
  private readonly hasHydratedTasks =
    getSsrState<TaskRecord[] | undefined>(undefined, { key: 'tasks' }) !== undefined;

  @Signal() tasks: TaskRecord[] = getSsrState<TaskRecord[]>([], { key: 'tasks', clone: true });
  @Signal() loading = !this.hasHydratedTasks;
  @Signal() errorMessage = '';
  @Signal() newTitle = '';

  @Computed()
  get completedCount(): number {
    return this.tasks.filter((t) => t.completed).length;
  }

  async refreshTasks() {
    this.loading = true;
    this.errorMessage = '';
    try {
      this.tasks = await api.tasks.list();
    } catch (err) {
      this.errorMessage = err instanceof HttpError ? err.message : 'Unable to reach /api/tasks';
    } finally {
      this.loading = false;
    }
  }

  onInit() {}

  afterViewInit() {
    if (!this.hasHydratedTasks) {
      this.refreshTasks();
    }
  }

  onDestroy() {}

  handleCreate = async (ev: Event) => {
    ev.preventDefault();
    const parsed = CreateTaskSchema.safeParse({ title: this.newTitle });
    if (!parsed.ok) {
      this.errorMessage = parsed.issues[0]?.message || 'Invalid task title';
      return;
    }
    this.errorMessage = '';
    try {
      const created = await api.tasks.create({ body: { title: parsed.data.title } });
      this.tasks = [created, ...this.tasks];
      this.newTitle = '';
      this.toast.show({ message: 'Task added', status: 'success' });
    } catch (err) {
      this.errorMessage = err instanceof HttpError ? err.message : 'Failed to create task';
    }
  };

  handleToggle = async (task: TaskRecord) => {
    try {
      const updated = await api.tasks.update({
        params: { id: task.id },
        body: { completed: !task.completed },
      });
      this.tasks = this.tasks.map((item) => (item.id === updated.id ? updated : item));
    } catch (err) {
      this.toast.show({
        message: err instanceof HttpError ? err.message : 'Failed to update task',
        status: 'danger',
      });
    }
  };

  handleDelete = async (task: TaskRecord) => {
    try {
      await api.tasks.remove({ params: { id: task.id } });
      this.tasks = this.tasks.filter((item) => item.id !== task.id);
      this.toast.show({ message: 'Task removed', status: 'info' });
    } catch (err) {
      this.toast.show({
        message: err instanceof HttpError ? err.message : 'Failed to remove task',
        status: 'danger',
      });
    }
  };

  render() {
    const { theme, toggleTheme } = this.themeSvc;

    return (
      <NcLayout class="fs-shell">
        <NcNavbar>
          <NcNavbarBrand>
            <strong>${webName}</strong>
          </NcNavbarBrand>
          <NcNavbarSpacer />
          <NcNavbarActions>
            <NcBadge status="primary">
              {this.completedCount}/{this.tasks.length} Done
            </NcBadge>
            <NcButton as="a" href="/__devtools" target="_blank" rel="noopener noreferrer" variant="ghost" size="sm">
              DevTools
            </NcButton>
            <NcButton variant="ghost" size="sm" onClick={() => toggleTheme()}>
              {theme.value === 'dark' ? 'Light' : 'Dark'}
            </NcButton>
          </NcNavbarActions>
        </NcNavbar>

        <main class="fs-main">
          {this.errorMessage ? (
            <NcAlert status="danger" title="Request Error">
              {this.errorMessage}
            </NcAlert>
          ) : null}

          <NcCard title="New Task">
            <form class="fs-form" onSubmit={this.handleCreate}>
              <div class="fs-form-input">
                <NcField label="Task Title">
                  <NcInput
                    value={this.newTitle}
                    placeholder="Ship zero-dependency full-stack feature"
                    onInput={(ev: unknown) => {
                      this.newTitle = readValue(ev);
                    }}
                  />
                </NcField>
              </div>
              <NcButton type="submit" status="primary">
                Add Task
              </NcButton>
            </form>
          </NcCard>

          <NcCard title="Tasks">
            {this.loading ? (
              <NcSpinner message="Loading tasks..." />
            ) : this.tasks.length === 0 ? (
              <p class="fs-empty">No tasks yet. Create your first task above.</p>
            ) : (
              <ul class="fs-task-list">
                {this.tasks.map((task) => (
                  <li key={task.id} class={task.completed ? 'fs-task-row is-done' : 'fs-task-row'}>
                    <NcCheckbox
                      checked={task.completed}
                      onChange={() => this.handleToggle(task)}
                    >
                      <span class="fs-task-title">{task.title}</span>
                    </NcCheckbox>
                    <NcButton variant="ghost" status="danger" size="sm" onClick={() => this.handleDelete(task)}>
                      Delete
                    </NcButton>
                  </li>
                ))}
              </ul>
            )}
          </NcCard>
        </main>

        <NcToastHost />
      </NcLayout>
    );
  }
}

if (typeof document !== 'undefined') {
  const mountEl = document.querySelector('#app');
  if (mountEl) {
    createApp(FullstackApp)
      .use(nulweldComponents({ theme: 'default' }))
      .mount(mountEl, { hydrate: Boolean(getSsrState(undefined)) });
  }
}
`;

  const testTs = `import test from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '@nulweld/web';
import { nulweldComponents } from '@nulweld/components';
import { FullstackApp } from './app.tsx';

test('${webName}: renders SSR state from shared contract', () => {
  const html = createApp(FullstackApp)
    .use(nulweldComponents({ theme: 'default' }))
    .renderToString({
      ssrState: {
        tasks: [{ id: '1', title: 'Workspace Task', completed: false, createdAt: '', updatedAt: '' }],
      },
    });
  assert.ok(html.includes('Workspace Task'));
});
`;

  return {
    [`${rootRel}/project.json`]: JSON.stringify(projectJson, null, 2) + '\n',
    [`${rootRel}/index.html`]: indexHtml,
    [`${rootRel}/styles.scss`]: stylesScss,
    [`${rootRel}/app.tsx`]: appTsx,
    [`${rootRel}/${webName}.test.ts`]: testTs,
  };
}

function assertNoSymlinkSegments(rootDir, targetPath) {
  const absRoot = path.resolve(rootDir);
  const absTarget = path.resolve(targetPath);
  const rel = path.relative(absRoot, absTarget);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return;
  let cur = absRoot;
  for (const seg of rel.split(path.sep)) {
    if (!seg || seg === '.') continue;
    cur = path.join(cur, seg);
    let st = null;
    try {
      st = fs.lstatSync(cur);
    } catch {
      break;
    }
    if (st.isSymbolicLink()) {
      throw new Error(
        `Refusing to write through symlink "${toPosix(path.relative(absRoot, cur))}" inside workspace.`,
      );
    }
  }
}

/**
 * Adds workspace library path mappings into root `tsconfig.json` without losing existing settings.
 */
export function upsertTsconfigPaths(workspaceRoot, entries, { silent = false } = {}) {
  const tsconfigPath = path.join(workspaceRoot, 'tsconfig.json');
  assertNoSymlinkSegments(workspaceRoot, tsconfigPath);
  const safeTsconfigPath = validateSafeDiskPath(workspaceRoot, tsconfigPath);
  if (!safeTsconfigPath) {
    throw new Error(`Refusing to update tsconfig.json outside workspace root: ${tsconfigPath}`);
  }
  if (!fs.existsSync(safeTsconfigPath)) return false;
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(safeTsconfigPath, 'utf8'));
  } catch (err) {
    if (!silent) {
      const aliases = Object.keys(entries || {}).join(', ');
      console.warn(
        `[nulweld] Warning: Could not update ${toPosix(path.relative(workspaceRoot, safeTsconfigPath) || 'tsconfig.json')} automatically (${err.message} — JSONC comments or trailing commas are not auto-rewritten). Add path mappings manually${aliases ? ` for: ${aliases}` : ''}.`,
      );
    }
    return false;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
  if (!parsed.compilerOptions || typeof parsed.compilerOptions !== 'object') {
    parsed.compilerOptions = {};
  }
  if (!parsed.compilerOptions.baseUrl) {
    parsed.compilerOptions.baseUrl = '.';
  }
  if (!parsed.compilerOptions.paths || typeof parsed.compilerOptions.paths !== 'object') {
    parsed.compilerOptions.paths = {};
  }
  for (const [alias, targets] of Object.entries(entries)) {
    parsed.compilerOptions.paths[alias] = targets;
  }
  assertNoSymlinkSegments(workspaceRoot, safeTsconfigPath);
  const serialized = JSON.stringify(parsed, null, 2) + '\n';
  const tmpPath = `${safeTsconfigPath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  try {
    fs.writeFileSync(tmpPath, serialized, 'utf8');
    fs.renameSync(tmpPath, safeTsconfigPath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {}
    throw err;
  }
  return true;
}

function toPascalCase(slug) {
  return String(slug || '')
    .split(/[^a-zA-Z0-9]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1).toLowerCase())
    .join('');
}

/**
 * Generates an idiomatic Nulweld full-stack CRUD vertical slice (`DTO`, `@Entity`,
 * `@Injectable` Service, `@Controller`, `@Module`, and runnable SQLite CRUD test).
 */
export function buildResourceFiles({
  resourceName,
  targetProject,
  sharedLib = null,
}) {
  const slug = sanitizeProjectName(resourceName, { strict: true });
  if (!/^[a-z]/.test(slug)) {
    throw new Error(
      `Invalid resource name "${resourceName}": resource names must start with an ASCII letter (a-z) so generated TypeScript classes and constants are valid identifiers.`,
    );
  }
  const pascal = toPascalCase(slug) || 'Resource';
  const tableName = slug.replace(/-/g, '_');
  const baseDir = `${targetProject.rootRel}/${slug}`;
  const files = {};

  const dtoContent = `import {
  IsIn,
  IsOptional,
  IsString,
  MaxLength,
  MinLength,
  Trim,
  classToSchema,
} from '@nulweld/schema';

export const ${pascal.toUpperCase()}_STATUSES = ['draft', 'active', 'archived'] as const;
export type ${pascal}Status = (typeof ${pascal.toUpperCase()}_STATUSES)[number];

export class Create${pascal}Dto {
  @Trim()
  @IsString()
  @MinLength(2)
  @MaxLength(120)
  name!: string;

  @IsOptional()
  @IsIn(${pascal.toUpperCase()}_STATUSES)
  status?: ${pascal}Status;
}

export class Update${pascal}Dto {
  @IsOptional()
  @Trim()
  @IsString()
  @MinLength(2)
  @MaxLength(120)
  name?: string;

  @IsOptional()
  @IsIn(${pascal.toUpperCase()}_STATUSES)
  status?: ${pascal}Status;
}

export const Create${pascal}Schema = classToSchema(Create${pascal}Dto);
export const Update${pascal}Schema = classToSchema(Update${pascal}Dto);

export interface ${pascal}Record {
  id: string;
  name: string;
  status: ${pascal}Status;
  createdAt: string | Date;
  updatedAt: string | Date;
}
`;

  let dtoImportSpecifier = `./${slug}.dto.ts`;
  if (sharedLib && sharedLib.importPath) {
    files[`${sharedLib.rootRel}/${slug}.dto.ts`] = dtoContent;
    dtoImportSpecifier = `${sharedLib.importPath}/${slug}.dto.ts`;
  } else {
    files[`${baseDir}/${slug}.dto.ts`] = dtoContent;
  }

  files[`${baseDir}/${slug}.entity.ts`] = `import {
  Column,
  CreateDateColumn,
  Entity,
  PrimaryGeneratedColumn,
  UpdateDateColumn,
} from '@nulweld/orm';

@Entity({ name: '${tableName}' })
export class ${pascal}Entity {
  @PrimaryGeneratedColumn('uuidv7')
  id!: string;

  @Column('varchar', { length: 120 })
  name!: string;

  @Column('varchar', { length: 32, default: 'draft' })
  status!: string;

  @CreateDateColumn()
  createdAt!: Date;

  @UpdateDateColumn()
  updatedAt!: Date;
}
`;

  files[`${baseDir}/${slug}.service.ts`] = `import { eq, getRepositoryToken, type Repository } from '@nulweld/orm';
import { Inject, Injectable, NotFoundException } from '@nulweld/server';
import type { Create${pascal}Dto, Update${pascal}Dto } from '${dtoImportSpecifier}';
import { ${pascal}Entity } from './${slug}.entity.ts';

@Injectable()
export class ${pascal}Service {
  constructor(
    @Inject(getRepositoryToken(${pascal}Entity))
    private readonly repo: Repository<${pascal}Entity>,
  ) {}

  async findAll(): Promise<${pascal}Entity[]> {
    return this.repo.find({
      order: { createdAt: 'DESC' },
    });
  }

  async findOne(id: string): Promise<${pascal}Entity> {
    const record = await this.repo.findOneBy({ id: eq(id) });
    if (!record) {
      throw new NotFoundException(\`${pascal} "\${id}" not found\`);
    }
    return record;
  }

  async create(dto: Create${pascal}Dto): Promise<${pascal}Entity> {
    return this.repo.save({
      name: dto.name,
      status: dto.status ?? 'draft',
    });
  }

  async update(id: string, dto: Update${pascal}Dto): Promise<${pascal}Entity> {
    const existing = await this.findOne(id);
    return this.repo.save({
      ...existing,
      name: dto.name !== undefined ? dto.name : existing.name,
      status: dto.status !== undefined ? dto.status : existing.status,
    });
  }

  async remove(id: string): Promise<{ deleted: true; id: string }> {
    await this.findOne(id);
    await this.repo.delete({ id: eq(id) });
    return { deleted: true, id };
  }
}
`;

  files[`${baseDir}/${slug}.controller.ts`] = `import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Inject,
  Param,
  Patch,
  Post,
} from '@nulweld/server';
import { Create${pascal}Dto, Update${pascal}Dto } from '${dtoImportSpecifier}';
import { ${pascal}Service } from './${slug}.service.ts';

@Controller('/api/${slug}')
export class ${pascal}Controller {
  constructor(@Inject(${pascal}Service) private readonly service: ${pascal}Service) {}

  @Get('/')
  list() {
    return this.service.findAll();
  }

  @Get('/:id')
  getOne(@Param('id') id: string) {
    return this.service.findOne(id);
  }

  @Post('/')
  @HttpCode(201)
  create(@Body(Create${pascal}Dto) body: Create${pascal}Dto) {
    return this.service.create(body);
  }

  @Patch('/:id')
  update(@Param('id') id: string, @Body(Update${pascal}Dto) body: Update${pascal}Dto) {
    return this.service.update(id, body);
  }

  @Delete('/:id')
  remove(@Param('id') id: string) {
    return this.service.remove(id);
  }
}
`;

  files[`${baseDir}/${slug}.module.ts`] = `import { Module, OrmModule } from '@nulweld/server';
import { ${pascal}Entity } from './${slug}.entity.ts';
import { ${pascal}Service } from './${slug}.service.ts';
import { ${pascal}Controller } from './${slug}.controller.ts';

@Module({
  imports: [OrmModule.forFeature([${pascal}Entity])],
  controllers: [${pascal}Controller],
  providers: [${pascal}Service],
  exports: [${pascal}Service],
})
export class ${pascal}Module {}
`;

  files[`${baseDir}/${slug}.test.ts`] = `import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Module, OrmModule, bodyParser, createServer } from '@nulweld/server';
import { Create${pascal}Schema } from '${dtoImportSpecifier}';
import { ${pascal}Entity } from './${slug}.entity.ts';
import { ${pascal}Module } from './${slug}.module.ts';

@Module({
  imports: [
    OrmModule.forRoot({
      type: 'sqlite',
      database: ':memory:',
      entities: [${pascal}Entity],
      synchronize: true,
    }),
    ${pascal}Module,
  ],
})
class Test${pascal}AppModule {}

describe('${pascal} CRUD Resource', () => {
  it('validates Create${pascal}Dto and completes full CRUD lifecycle via HTTP', async () => {
    assert.equal(Create${pascal}Schema.safeParse({ name: 'x' }).ok, false);
    assert.equal(Create${pascal}Schema.safeParse({ name: 'Alpha', status: 'active' }).ok, true);

    const app = await createServer(Test${pascal}AppModule, { autoInit: false });
    app.use(bodyParser());
    await app.init();
    try {
      const createRes = await app.fetch(
        new Request('http://localhost/api/${slug}', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ name: 'First ${pascal}', status: 'active' }),
        }),
      );
      assert.equal(createRes.status, 201);
      const created = await createRes.json();
      assert.equal(created.name, 'First ${pascal}');
      assert.equal(created.status, 'active');

      const listRes = await app.fetch(new Request('http://localhost/api/${slug}'));
      assert.equal(listRes.status, 200);
      const list = await listRes.json();
      assert.equal(list.length, 1);

      const patchRes = await app.fetch(
        new Request(\`http://localhost/api/${slug}/\${created.id}\`, {
          method: 'PATCH',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ status: 'archived' }),
        }),
      );
      assert.equal(patchRes.status, 200);
      const updated = await patchRes.json();
      assert.equal(updated.status, 'archived');

      const delRes = await app.fetch(
        new Request(\`http://localhost/api/${slug}/\${created.id}\`, { method: 'DELETE' }),
      );
      assert.equal(delRes.status, 200);

      const missingRes = await app.fetch(
        new Request(\`http://localhost/api/${slug}/\${created.id}\`),
      );
      assert.equal(missingRes.status, 404);
    } finally {
      await app.close();
    }
  });
});
`;

  return { files, slug, pascal, baseDir };
}

/**
 * Scaffolds a new `app` (`frontend`, `backend`, or `fullstack`), `lib` (`isomorphic`, `browser`, `node`),
 * or CRUD `resource` inside an existing Nulweld workspace (`nulweld generate` / `nulweld g`).
 */
export async function generateProject({
  generator,
  name,
  appType = 'frontend',
  render = 'spa',
  runtime = 'isomorphic',
  scope = null,
  importPath = null,
  project = null,
  shared = null,
  port = undefined,
  apiPort = undefined,
  dir = process.cwd(),
  dryRun = false,
  force = false,
  silent = false,
} = {}) {
  const gen = typeof generator === 'string' ? generator.trim().toLowerCase() : '';
  if (!VALID_GENERATORS.includes(gen)) {
    throw new Error(`Unknown generator "${generator}". Supported generators: ${VALID_GENERATORS.join(', ')}.`);
  }

  const cleanName = sanitizeProjectName(name, { strict: true });
  const cleanScope =
    typeof scope === 'string' && scope.trim()
      ? sanitizeProjectName(scope.trim(), { strict: true })
      : null;
  const targetBaseDir = path.resolve(process.cwd(), dir);
  const detectedRoot = findWorkspaceRoot(targetBaseDir);
  const effectiveRoot = isPathInside(detectedRoot, targetBaseDir) ? detectedRoot : targetBaseDir;
  const workspace = loadWorkspace(targetBaseDir, { rootDir: effectiveRoot });
  if (!workspace.configPath) {
    throw new Error(
      `No nulweld.json workspace root found from "${dir}". Run "nulweld init <dir>" to create a workspace first.`
    );
  }

  const { appsDir, libsDir, distDir } = workspace.layout;
  const fileMap = {};
  const tsconfigPaths = {};
  const createdProjects = [];
  const targetDirs = [];

  if (gen === 'resource') {
    const nodeApps = workspace.projectList.filter(
      (p) => p.projectType === 'application' && p.runtime === 'node',
    );
    let targetProj = null;
    if (typeof project === 'string' && project.trim()) {
      targetProj = workspace.projects?.[project.trim()] || null;
      if (!targetProj) {
        const avail = nodeApps.map((p) => p.name).join(', ') || '(none)';
        throw new Error(`Unknown backend project "${project}". Available Node apps: ${avail}`);
      }
      if (targetProj.projectType !== 'application' || targetProj.runtime !== 'node') {
        throw new Error(
          `Project "${targetProj.name}" (${targetProj.projectType}, runtime "${targetProj.runtime}") cannot host resources; resources require a runtime:node backend application.`,
        );
      }
    } else if (nodeApps.length === 1) {
      targetProj = nodeApps[0];
    } else {
      const avail = nodeApps.map((p) => p.name).join(', ') || '(none)';
      throw new Error(
        nodeApps.length === 0
          ? 'No backend (runtime:node) application found in workspace. Create one first with "nulweld g app api --type backend".'
          : `Multiple backend applications found (${avail}). Specify one with "--project <name>".`,
      );
    }

    let sharedProj = null;
    if (typeof shared === 'string' && shared.trim()) {
      sharedProj = workspace.projects?.[shared.trim()] || null;
      if (!sharedProj || sharedProj.projectType !== 'library' || sharedProj.runtime !== 'isomorphic') {
        throw new Error(
          `Shared library "${shared}" must be an existing runtime:isomorphic library in this workspace.`,
        );
      }
    }

    const resData = buildResourceFiles({
      resourceName: cleanName,
      targetProject: targetProj,
      sharedLib: sharedProj,
    });
    Object.assign(fileMap, resData.files);
    targetDirs.push(resData.baseDir);
    createdProjects.push({
      name: `${targetProj.name}/${resData.slug}`,
      projectType: 'resource',
      runtime: 'node',
      rootRel: resData.baseDir,
      importPath: sharedProj?.importPath || null,
    });
  } else if (gen === 'lib') {
    const rt = typeof runtime === 'string' ? runtime.trim().toLowerCase() : 'isomorphic';
    if (!VALID_LIB_RUNTIMES.includes(rt)) {
      throw new Error(`Unknown library runtime "${runtime}". Supported runtimes: ${VALID_LIB_RUNTIMES.join(', ')}.`);
    }
    const resolvedImportPath =
      typeof importPath === 'string' && importPath.trim()
        ? validateImportPath(importPath)
        : validateImportPath(`@${workspace.scope}/${cleanName}`);
    const libRootRel = `${libsDir}/${cleanName}`;
    const existingImportOwner = workspace.libsByImportPath?.[resolvedImportPath];
    if (
      existingImportOwner &&
      (!force || !sameDiskPath(existingImportOwner.rootDir, path.resolve(workspace.rootDir, libRootRel)))
    ) {
      throw new Error(
        `Import path "${resolvedImportPath}" is already used by workspace project "${existingImportOwner.name}".`
      );
    }
    targetDirs.push(libRootRel);
    Object.assign(
      fileMap,
      buildLibraryFiles({
        libName: cleanName,
        libsDir,
        runtime: rt,
        importPath: resolvedImportPath,
        scopeTag: cleanScope || 'shared',
      })
    );
    tsconfigPaths[resolvedImportPath] = [`./${libRootRel}/index.ts`];
    tsconfigPaths[`${resolvedImportPath}/*`] = [`./${libRootRel}/*`];
    createdProjects.push({ name: cleanName, projectType: 'library', runtime: rt, rootRel: libRootRel, importPath: resolvedImportPath });
  } else {
    const kind = typeof appType === 'string' ? appType.trim().toLowerCase() : 'frontend';
    if (!VALID_APP_TYPES.includes(kind)) {
      throw new Error(`Unknown app type "${appType}". Supported types: ${VALID_APP_TYPES.join(', ')}.`);
    }
    const normRender = typeof render === 'string' && render.trim() ? render.trim().toLowerCase() : 'spa';
    if (!VALID_RENDER_MODES.includes(normRender)) {
      throw new Error(`Unknown render mode "${render}". Supported render modes: ${VALID_RENDER_MODES.join(', ')}.`);
    }
    const scopeTag = cleanScope || cleanName;

    if (kind === 'frontend') {
      const rootRel = `${appsDir}/${cleanName}`;
      targetDirs.push(rootRel);
      Object.assign(
        fileMap,
        buildFrontendAppFiles({ appName: cleanName, appsDir, distDir, scopeTag, port: port ?? 4200 })
      );
      createdProjects.push({ name: cleanName, projectType: 'application', runtime: 'browser', rootRel });
    } else if (kind === 'backend') {
      const rootRel = `${appsDir}/${cleanName}`;
      targetDirs.push(rootRel);
      Object.assign(
        fileMap,
        buildBackendAppFiles({
          apiName: cleanName,
          appsDir,
          distDir,
          scopeTag,
          port: port ?? apiPort ?? 3000,
          renderMode: 'api-only',
        })
      );
      createdProjects.push({ name: cleanName, projectType: 'application', runtime: 'node', rootRel });
    } else {
      const webName = `${cleanName}-web`;
      const apiName = `${cleanName}-api`;
      const sharedName = `${cleanName}-shared`;
      const sharedImportPath = validateImportPath(`@${workspace.scope}/${sharedName}`);
      const sharedRel = `${libsDir}/${sharedName}`;
      const webRel = `${appsDir}/${webName}`;
      const apiRel = `${appsDir}/${apiName}`;
      const existingImportOwner = workspace.libsByImportPath?.[sharedImportPath];
      if (
        existingImportOwner &&
        (!force || !sameDiskPath(existingImportOwner.rootDir, path.resolve(workspace.rootDir, sharedRel)))
      ) {
        throw new Error(
          `Import path "${sharedImportPath}" is already used by workspace project "${existingImportOwner.name}".`
        );
      }
      targetDirs.push(sharedRel, webRel, apiRel);

      Object.assign(
        fileMap,
        buildSharedTasksLibFiles({ libName: sharedName, libsDir, importPath: sharedImportPath, scopeTag }),
        buildFullstackWebAppFiles({
          webName,
          apiName,
          sharedImportPath,
          appsDir,
          distDir,
          scopeTag,
          port: port ?? 4200,
          apiPort: apiPort ?? 3000,
          renderMode: normRender,
        }),
        buildBackendAppFiles({
          apiName,
          appsDir,
          distDir,
          scopeTag,
          port: apiPort ?? 3000,
          renderMode: normRender,
          clientProjectName: webName,
          sharedImportPath,
        })
      );
      tsconfigPaths[sharedImportPath] = [`./${sharedRel}/index.ts`];
      tsconfigPaths[`${sharedImportPath}/*`] = [`./${sharedRel}/*`];
      createdProjects.push(
        { name: sharedName, projectType: 'library', runtime: 'isomorphic', rootRel: sharedRel, importPath: sharedImportPath },
        { name: webName, projectType: 'application', runtime: 'browser', rootRel: webRel },
        { name: apiName, projectType: 'application', runtime: 'node', rootRel: apiRel }
      );
    }
  }

  // Validate project name collisions against existing workspace projects
  if (gen !== 'resource') {
    for (const proj of createdProjects) {
      const existing = workspace.projects?.[proj.name];
      if (
        existing &&
        (!force || !sameDiskPath(existing.rootDir, path.resolve(workspace.rootDir, proj.rootRel)))
      ) {
        throw new Error(
          `Project "${proj.name}" already exists in workspace at "${existing.rootRel}". Choose another name or pass --force.`
        );
      }
    }
  }

  // Validate safety and collision rules before writing anything
  for (const relDir of targetDirs) {
    const absDir = validateSafeDiskPath(workspace.rootDir, path.resolve(workspace.rootDir, relDir));
    if (!absDir || !isPathInside(workspace.rootDir, absDir)) {
      throw new Error(`Refusing to generate project outside workspace root: ${relDir}`);
    }
    assertNoSymlinkSegments(workspace.rootDir, absDir);
    if (fs.existsSync(absDir)) {
      const stat = fs.statSync(absDir);
      if (!stat.isDirectory()) {
        throw new Error(`Target path "${relDir}" already exists and is not a directory.`);
      }
      if (fs.readdirSync(absDir).length > 0 && !force) {
        throw new Error(`Target directory "${relDir}" already exists and is not empty. Pass --force to overwrite.`);
      }
    }
  }

  const resolvedFilePlan = [];
  for (const [relPosix, content] of Object.entries(fileMap)) {
    const absFile = validateSafeDiskPath(workspace.rootDir, path.resolve(workspace.rootDir, ...relPosix.split('/')));
    if (!absFile) {
      throw new Error(`Refusing to write unsafe path "${relPosix}".`);
    }
    assertNoSymlinkSegments(workspace.rootDir, absFile);
    if (fs.existsSync(absFile)) {
      const st = fs.statSync(absFile);
      if (st.isDirectory()) {
        throw new Error(`Target file path "${relPosix}" already exists as a directory.`);
      }
      if (!force) {
        throw new Error(`Target file "${relPosix}" already exists. Pass --force to overwrite.`);
      }
    }
    resolvedFilePlan.push({ relPosix, absFile, content });
  }

  const writtenFiles = [];
  if (dryRun) {
    for (const { relPosix } of resolvedFilePlan) {
      writtenFiles.push(toPosix(relPosix));
    }
    writtenFiles.sort();
    return {
      workspaceRoot: workspace.rootDir,
      generator: gen,
      dryRun: true,
      projects: createdProjects,
      files: writtenFiles,
    };
  }

  for (const { relPosix, absFile, content } of resolvedFilePlan) {
    fs.mkdirSync(path.dirname(absFile), { recursive: true });
    fs.writeFileSync(absFile, content, 'utf8');
    writtenFiles.push(toPosix(relPosix));
  }
  writtenFiles.sort();

  if (Object.keys(tsconfigPaths).length > 0) {
    upsertTsconfigPaths(workspace.rootDir, tsconfigPaths, { silent });
  }

  if (!silent) {
    const c = createStyler();
    console.log('');
    console.log(formatRailStart(`Generate ${gen}`, createdProjects.map((p) => p.name).join(', ')));
    console.log(formatRailLine(''));
    for (const p of createdProjects) {
      const alias = p.importPath ? ` ${c.cyan(`(${p.importPath})`)}` : '';
      console.log(
        formatRailLine(
          `${c.green('+')} ${c.bold(p.name.padEnd(18))} ${c.dim(`[${p.projectType}, ${p.runtime}]`)} ${c.gray(GLYPHS.arrow)} ${c.white(p.rootRel)}${alias}`,
        ),
      );
    }
    console.log(formatRailLine(''));
    console.log(formatRailEnd(`Created ${writtenFiles.length} files (0 external dependencies)`));
    console.log('');
  }

  return {
    workspaceRoot: workspace.rootDir,
    generator: gen,
    projects: createdProjects,
    files: writtenFiles,
  };
}
