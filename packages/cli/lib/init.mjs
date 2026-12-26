/**
 * Project scaffolding (`init`) for Nulweld (`frontend` & `fullstack` templates).
 * Every scaffolded project is 100% zero-dependency, tokens-only SCSS,
 * passes `auditProject({ dir })` with 0 violations, and builds out of the box.
 */

import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { escapeHtmlAttr } from './html.mjs';

export const VALID_INIT_TEMPLATES = Object.freeze(['frontend', 'fullstack']);
export const VALID_RENDER_MODES = Object.freeze(['ssr', 'spa', 'api-only']);

const BASE_BROWSER_IMPORTS = Object.freeze({
  '@nulweld/web': '/packages/core/index.js',
  '@nulweld/router': '/packages/router/index.js',
  '@nulweld/i18n': '/packages/i18n/index.js',
  '@nulweld/http': '/packages/http/index.js',
  '@nulweld/schema': '/packages/schema/index.js',
  '@nulweld/ui': '/packages/ui/index.js',
  '@nulweld/styles/': '/packages/styles/',
});

/**
 * Sanitizes an arbitrary project name into a safe npm package name
 * (`pkg-name` or `@scope/pkg-name`). Throws if `strict` is true and empty.
 */
export function sanitizePackageName(rawName, { fallback = 'nulweld-app', strict = false } = {}) {
  const input = typeof rawName === 'string' ? rawName.trim() : '';
  if (!input) {
    if (strict) {
      throw new Error('Invalid --name value: package name cannot be empty.');
    }
    return fallback;
  }

  const cleanSegment = (seg) =>
    seg
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, '-')
      .replace(/\.{2,}/g, '-')
      .replace(/^[-._]+|[-._]+$/g, '');

  if (input.startsWith('@') && input.includes('/')) {
    const slashIdx = input.indexOf('/');
    const scope = cleanSegment(input.slice(1, slashIdx));
    const pkg = cleanSegment(input.slice(slashIdx + 1));
    if (scope && pkg) {
      return `@${scope}/${pkg}`;
    }
    if (strict) {
      throw new Error(`Invalid scoped --name value "${rawName}".`);
    }
    return pkg || fallback;
  }

  const cleaned = cleanSegment(input);
  if (!cleaned) {
    if (strict) {
      throw new Error(`Invalid --name value "${rawName}": must contain alphanumeric characters.`);
    }
    return fallback;
  }
  return cleaned;
}

function buildImportMapJson() {
  return JSON.stringify({ imports: BASE_BROWSER_IMPORTS }, null, 4)
    .split('\n')
    .map((line, idx) => (idx === 0 ? `  ${line}` : `  ${line}`))
    .join('\n');
}

function buildFrontendTemplateFiles(pkgName) {
  const safeTitle = escapeHtmlAttr(pkgName);

  const packageJson = {
    name: pkgName,
    version: '0.1.0',
    private: true,
    type: 'module',
    engines: {
      node: '>=24.0.0',
    },
    scripts: {
      start: 'nulweld dev . --port 3000',
      dev: 'nulweld dev . --port 3000',
      build: 'nulweld build . --out dist',
      audit: 'nulweld audit .',
    },
    dependencies: {},
    devDependencies: {},
  };

  const resolveJson = {
    name: pkgName,
    version: '0.1.0',
    imports: { ...BASE_BROWSER_IMPORTS },
  };

  const tsconfigJson = {
    compilerOptions: {
      target: 'ES2023',
      module: 'ESNext',
      moduleResolution: 'bundler',
      jsx: 'react-jsx',
      jsxImportSource: '@nulweld/web',
      experimentalDecorators: true,
      emitDecoratorMetadata: true,
      allowImportingTsExtensions: true,
      noEmit: true,
      strict: true,
      skipLibCheck: true,
    },
    include: ['src/**/*'],
  };

  const indexHtml = `<!DOCTYPE html>
<html lang="en" class="rc-theme-default">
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
  <script type="module" src="/src/app.tsx"></script>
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
  RcBadge,
  RcButton,
  RcCard,
  RcField,
  RcInput,
  RcLayout,
  RcNavbar,
  RcNavbarActions,
  RcNavbarBrand,
  RcNavbarSpacer,
  RcToastHost,
  THEME_TOKEN,
  TOAST_TOKEN,
  nulweldUI,
} from '@nulweld/ui';

function readValue(ev: unknown): string {
  if (typeof ev === 'string') return ev;
  const target = (ev as { target?: { value?: string } } | null)?.target;
  return target?.value ?? '';
}

@Component()
class App extends Component {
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
      <RcLayout class="app-shell">
        <RcNavbar>
          <RcNavbarBrand>
            <strong>${pkgName}</strong>
          </RcNavbarBrand>
          <RcNavbarSpacer />
          <RcNavbarActions>
            <RcBadge status="primary">Zero-Dep</RcBadge>
            <RcButton variant="ghost" size="sm" onClick={() => toggleTheme()}>
              {theme.value === 'dark' ? 'Light Theme' : 'Dark Theme'}
            </RcButton>
          </RcNavbarActions>
        </RcNavbar>

        <main class="app-main">
          <div class="hero-header">
            <div>
              <h1>Hello, {this.greetingName || 'Developer'}</h1>
              <p>Native .tsx, .scss, fine-grained Signals, and Fluent UI with zero dependencies.</p>
            </div>
            <RcBadge status="success">Theme: {theme.value}</RcBadge>
          </div>

          <RcCard title="Interactive Signals Counter">
            <p>Edit the greeting or increment the signal counter to observe instant fine-grained updates.</p>

            <RcField label="Greeting Name">
              <RcInput
                value={this.greetingName}
                placeholder="Enter your name"
                onInput={(ev: unknown) => {
                  this.greetingName = readValue(ev);
                }}
              />
            </RcField>

            <div class="counter-row">
              <span class="stat-pill">
                Count: <strong>{this.count}</strong>
              </span>
              <span class="stat-pill">
                Doubled: <strong>{this.doubled}</strong>
              </span>
              <RcButton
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
              </RcButton>
              <RcButton
                variant="outline"
                onClick={() => {
                  this.count = 0;
                }}
              >
                Reset
              </RcButton>
            </div>
          </RcCard>
        </main>

        <RcToastHost />
      </RcLayout>
    );
  }
}

createApp(App)
  .use(nulweldUI({ theme: 'default' }))
  .mount('#app');
`;

  const readmeMd = `# ${pkgName}

Zero-dependency Nulweld frontend application (native \`.tsx\`, \`.scss\`, Signals, and Fluent \`@nulweld/ui\`).

## Commands

\`\`\`bash
# Start local dev server with native TSX/SCSS compilation and live reload
npx nulweld dev . --port 3000

# Create a content-hashed production build in ./dist
npx nulweld build . --out dist

# Verify zero-dependency purity and browser import boundaries
npx nulweld audit .
\`\`\`

## Structure

- \`index.html\` — Entry HTML with native import map and Nulweld Styles
- \`styles.scss\` — Token-driven SCSS supporting Light (\`.rc-theme-default\`) and Dark (\`.rc-theme-dark\`) themes
- \`src/app.tsx\` — Root TSX component using \`@nulweld/web\` Signals and \`@nulweld/ui\`
- \`nulweld.json\` — Browser module import map
- \`tsconfig.json\` — Editor TypeScript / TSX IntelliSense configuration (\`noEmit: true\`)
`;

  return {
    'package.json': JSON.stringify(packageJson, null, 2) + '\n',
    'nulweld.json': JSON.stringify(resolveJson, null, 2) + '\n',
    'tsconfig.json': JSON.stringify(tsconfigJson, null, 2) + '\n',
    'index.html': indexHtml,
    'styles.scss': stylesScss,
    'src/app.tsx': appTsx,
    'README.md': readmeMd,
  };
}

function buildFullstackTemplateFiles(pkgName, renderMode = 'spa') {
  const safeTitle = escapeHtmlAttr(pkgName);
  const isSsr = renderMode === 'ssr';
  const isSpa = renderMode === 'spa';

  const devCmd = isSsr
    ? 'nulweld dev web --api server/main.ts --ssr --port 3000 --api-port 4000'
    : 'nulweld dev web --api server/main.ts --port 3000 --api-port 4000';

  const packageJson = {
    name: pkgName,
    version: '0.1.0',
    private: true,
    type: 'module',
    engines: {
      node: '>=24.0.0',
    },
    scripts: {
      start: devCmd,
      dev: devCmd,
      server: 'nulweld server server/main.ts --watch --port 4000',
      build: 'nulweld build web --out dist --api server/main.ts',
      'start:prod': 'node dist/server/main.js',
      audit: 'nulweld audit .',
    },
    dependencies: {},
    devDependencies: {},
  };

  const resolveJson = {
    name: pkgName,
    version: '0.1.0',
    imports: { ...BASE_BROWSER_IMPORTS },
  };

  const tsconfigJson = {
    compilerOptions: {
      target: 'ES2023',
      module: 'ESNext',
      moduleResolution: 'bundler',
      jsx: 'react-jsx',
      jsxImportSource: '@nulweld/web',
      experimentalDecorators: true,
      emitDecoratorMetadata: true,
      allowImportingTsExtensions: true,
      noEmit: true,
      strict: true,
      skipLibCheck: true,
    },
    include: ['shared/**/*', 'server/**/*', 'web/**/*'],
  };

  const taskDtoTs = `import {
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
import { nulweldUI } from '@nulweld/ui';
`
    : isSpa
      ? `import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
`
      : '';

  const ssrWebImport = isSsr
    ? `import { FullstackApp } from '../web/app.tsx';\n`
    : '';

  const webHostingBlock = isSsr
    ? `  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  const defaultWebRoot =
    opts.webRoot ??
    process.env.NULWELD_WEB_DIR ??
    (fs.existsSync(path.resolve(__dirname, '../client/index.html'))
      ? path.resolve(__dirname, '../client')
      : path.resolve(__dirname, '../web'));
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
              .use(nulweldUI({ theme: 'default' }))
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

  const webAppServerImport = isSsr || isSpa ? '  WebAppModule,\n' : '';

  const appModuleTs = `${serverImportsExtra}import { DevToolsModule } from '@nulweld/devtools';
import { eq, getRepositoryToken, type Repository } from '@nulweld/orm';
import {
  Body,
  Controller,
  Delete,
  Get,
  HealthModule,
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
import { CreateTaskDto, UpdateTaskDto } from '../shared/task.dto.ts';
import { TaskEntity } from './entities.ts';
${ssrWebImport}
@Injectable()
export class TasksService implements OnModuleInit, OnApplicationBootstrap, OnApplicationShutdown {
  constructor(
    @Inject(getRepositoryToken(TaskEntity))
    private readonly tasksRepo: Repository<TaskEntity>,
  ) {}

  onModuleInit(): void {
    // Runs once in topological dependency order when the module container compiles
  }

  onApplicationBootstrap(): void {
    // Runs after all routes, middleware, and gateways are registered
  }

  onApplicationShutdown(_signal?: string): void {
    // Final cleanup after in-flight traffic drains and onModuleDestroy() completes
  }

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

export interface CreateFullstackAppOptions {
  database?: string;
  synchronize?: boolean;
  devToolsEnabled?: boolean;
  accessLog?: boolean;
  shutdownHooks?: boolean;
  webRoot?: string;
}

export async function createFullstackApp(opts: CreateFullstackAppOptions = {}) {
  const isProd = process.env.NODE_ENV === 'production';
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
        title: '${pkgName} DevTools',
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
import { createFullstackApp } from './app.module.ts';

export async function bootstrap() {
  const port = Number(process.env.PORT ?? 4000);
  const host = String(process.env.HOST || '127.0.0.1');
  const database = process.env.DATABASE_PATH || ':memory:';

  const app = await createFullstackApp({ database });
  const info = await app.listen({ port, host });
  const displayHost = host.includes(':') && !host.startsWith('[') ? \`[\${host}]\` : host;
  const baseUrl = \`http://\${displayHost}:\${info.port}\`;

  console.log(\`\\n  ${pkgName} API ready at \${baseUrl}/api/tasks\`);
  if (process.env.NODE_ENV !== 'production') {
    console.log(\`  DevTools UI: \${baseUrl}/__devtools\`);
  }
  console.log(\`  Health:      \${baseUrl}/health/live\\n\`);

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

  const webIndexHtml = `<!DOCTYPE html>
<html lang="en" class="rc-theme-default">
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

  const webStylesScss = `$container-max: 960px;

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

  const webAppTsx = `import {
  Component,
  Computed,
  Signal,
  createApp,
  getSsrState,
  inject,
} from '@nulweld/web';
import { createTypedClient, HttpError } from '@nulweld/http';
import { s } from '@nulweld/schema';
import {
  RcAlert,
  RcBadge,
  RcButton,
  RcCard,
  RcCheckbox,
  RcField,
  RcInput,
  RcLayout,
  RcNavbar,
  RcNavbarActions,
  RcNavbarBrand,
  RcNavbarSpacer,
  RcSpinner,
  RcToastHost,
  THEME_TOKEN,
  TOAST_TOKEN,
  nulweldUI,
} from '@nulweld/ui';
import type { CreateTaskInput, TaskRecord, UpdateTaskInput } from '../shared/task.dto.ts';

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

const TaskTitleSchema = s.object({
  title: s.string().trim().min(2, 'Task title must be at least 2 characters').max(160),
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

  onInit() {
    // Runs synchronously once on initialization (both SSR and browser)
  }

  afterViewInit() {
    if (!this.hasHydratedTasks) {
      this.refreshTasks();
    }
  }

  onDestroy() {
    // Cleanup subscriptions or timers on unmount
  }

  handleCreate = async (ev: Event) => {
    ev.preventDefault();
    const parsed = TaskTitleSchema.safeParse({ title: this.newTitle });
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
      <RcLayout class="fs-shell">
        <RcNavbar>
          <RcNavbarBrand>
            <strong>${pkgName}</strong>
          </RcNavbarBrand>
          <RcNavbarSpacer />
          <RcNavbarActions>
            <RcBadge status="primary">
              {this.completedCount}/{this.tasks.length} Done
            </RcBadge>
            <RcButton as="a" href="/__devtools" target="_blank" rel="noopener noreferrer" variant="ghost" size="sm">
              DevTools
            </RcButton>
            <RcButton variant="ghost" size="sm" onClick={() => toggleTheme()}>
              {theme.value === 'dark' ? 'Light' : 'Dark'}
            </RcButton>
          </RcNavbarActions>
        </RcNavbar>

        <main class="fs-main">
          {this.errorMessage ? (
            <RcAlert status="danger" title="Request Error">
              {this.errorMessage}
            </RcAlert>
          ) : null}

          <RcCard title="New Task">
            <form class="fs-form" onSubmit={this.handleCreate}>
              <div class="fs-form-input">
                <RcField label="Task Title">
                  <RcInput
                    value={this.newTitle}
                    placeholder="Ship zero-dependency full-stack feature"
                    onInput={(ev: unknown) => {
                      this.newTitle = readValue(ev);
                    }}
                  />
                </RcField>
              </div>
              <RcButton type="submit" status="primary">
                Add Task
              </RcButton>
            </form>
          </RcCard>

          <RcCard title="Tasks">
            {this.loading ? (
              <RcSpinner message="Loading tasks..." />
            ) : this.tasks.length === 0 ? (
              <p class="fs-empty">No tasks yet. Create your first task above.</p>
            ) : (
              <ul class="fs-task-list">
                {this.tasks.map((task) => (
                  <li key={task.id} class={task.completed ? 'fs-task-row is-done' : 'fs-task-row'}>
                    <RcCheckbox
                      checked={task.completed}
                      onChange={() => this.handleToggle(task)}
                    >
                      <span class="fs-task-title">{task.title}</span>
                    </RcCheckbox>
                    <RcButton variant="ghost" status="danger" size="sm" onClick={() => this.handleDelete(task)}>
                      Delete
                    </RcButton>
                  </li>
                ))}
              </ul>
            )}
          </RcCard>
        </main>

        <RcToastHost />
      </RcLayout>
    );
  }
}

if (typeof document !== 'undefined') {
  const mountEl = document.querySelector('#app');
  if (mountEl) {
    createApp(FullstackApp)
      .use(nulweldUI({ theme: 'default' }))
      .mount(mountEl, { hydrate: Boolean(getSsrState(undefined)) });
  }
}
`;

  const renderDescription = isSsr
    ? 'Backend serves hashed static assets AND server-renders `.tsx` HTML via `WebAppModule` (`mode: \'ssr\'`) with automatic client hydration.'
    : isSpa
      ? 'Backend serves the compiled hashed SPA on a single production port via `WebAppModule` (`mode: \'spa\'`).'
      : 'Decoupled backend API + standalone static frontend build (`render: api-only`).';

  const readmeMd = `# ${pkgName}

Zero-dependency Nulweld full-stack application (\`@nulweld/web\`, \`@nulweld/ui\`, \`@nulweld/http\`, \`@nulweld/schema\`, \`@nulweld/orm\`, \`@nulweld/server\`, and \`@nulweld/devtools\`).

**Hosting / Rendering Mode:** \`${renderMode}\` — ${renderDescription}

## Commands

\`\`\`bash
# Start full-stack dev server (frontend on :3000, API on :4000, auto-proxy${isSsr ? ' + live SSR' : ''})
npx ${devCmd}

# Run backend API standalone with watch + automatic decorator & TSX loading
npx nulweld server server/main.ts --watch --port 4000

# Build hashed static frontend (dist/client) + ahead-of-time compiled Node server (dist/server)
npx nulweld build web --out dist --api server/main.ts

# Run ${renderMode === 'api-only' ? 'compiled production API server' : 'single-port production server'} (plain Node 24)
NODE_ENV=production node dist/server/main.js

# Verify zero-dependency purity and browser vs Node import boundaries
npx nulweld audit .
\`\`\`

## Endpoints

- \`GET /api/tasks\` — List tasks
- \`POST /api/tasks\` — Create task (validated with \`CreateTaskDto\`)
- \`PATCH /api/tasks/:id\` — Update task
- \`DELETE /api/tasks/:id\` — Delete task
- \`GET /__devtools\` — Nulweld DevTools Portal (disabled automatically in production)
- \`GET /health/live\` — Health probe
`;

  return {
    'package.json': JSON.stringify(packageJson, null, 2) + '\n',
    'nulweld.json': JSON.stringify(resolveJson, null, 2) + '\n',
    'tsconfig.json': JSON.stringify(tsconfigJson, null, 2) + '\n',
    'shared/task.dto.ts': taskDtoTs,
    'server/entities.ts': entitiesTs,
    'server/app.module.ts': appModuleTs,
    'server/main.ts': mainTs,
    'web/index.html': webIndexHtml,
    'web/styles.scss': webStylesScss,
    'web/app.tsx': webAppTsx,
    'README.md': readmeMd,
  };
}

/**
 * Interactive zero-dependency CLI wizard (`node:readline/promises`) letting users choose
 * project directory, package name, template (`fullstack` vs `frontend`), and for full-stack apps
 * the backend hosting & rendering mode (`ssr`, `spa`, or `api-only`).
 */
export async function promptInitOptions({
  dir = undefined,
  template = undefined,
  render = undefined,
  name = undefined,
  force = false,
  input = process.stdin,
  output = process.stdout,
} = {}) {
  const rl = readline.createInterface({
    input,
    output,
    terminal: Boolean(input && input.isTTY && output && output.isTTY),
  });

  // Queue incoming lines so interactive TTYs AND piped/PassThrough streams both work reliably
  const queuedLines = [];
  const waiters = [];
  let closed = false;
  let aborted = false;

  const createAbortError = () => new Error('Project initialization cancelled.');

  rl.on('SIGINT', () => {
    aborted = true;
    closed = true;
    while (waiters.length > 0) {
      const { reject } = waiters.shift();
      reject(createAbortError());
    }
    rl.close();
  });
  rl.on('line', (line) => {
    if (waiters.length > 0) {
      const { resolve } = waiters.shift();
      resolve(line);
    } else {
      queuedLines.push(line);
    }
  });
  rl.on('close', () => {
    closed = true;
    while (waiters.length > 0) {
      const { reject } = waiters.shift();
      reject(createAbortError());
    }
  });

  const ask = (promptText) => {
    if (aborted) {
      return Promise.reject(createAbortError());
    }
    output.write(promptText);
    if (queuedLines.length > 0) {
      return Promise.resolve(queuedLines.shift());
    }
    if (closed) {
      return Promise.reject(createAbortError());
    }
    return new Promise((resolve, reject) => {
      waiters.push({ resolve, reject });
    });
  };

  try {
    output.write('\n  Nulweld Interactive Project Setup (Zero-Dependency)\n\n');

    let resolvedDir = typeof dir === 'string' && dir.trim() ? dir.trim() : '';
    if (!resolvedDir) {
      const answer = (await ask('  Project directory [my-nulweld-app]: ')).trim();
      resolvedDir = answer || 'my-nulweld-app';
    }

    const defaultPkgName = sanitizePackageName(path.basename(resolvedDir), { fallback: 'nulweld-app' });
    let resolvedName = name;
    if (resolvedName === undefined || resolvedName === null) {
      const answer = (await ask(`  Package name [${defaultPkgName}]: `)).trim();
      resolvedName = answer || defaultPkgName;
    }

    let resolvedTemplate = typeof template === 'string' && template.trim() ? template.trim().toLowerCase() : '';
    if (!resolvedTemplate) {
      output.write('\n  Select project template:\n');
      output.write('    1) fullstack  — Frontend + Node 24 Backend + ORM + DevTools (Recommended)\n');
      output.write('    2) frontend   — Zero-dep SPA with TSX, SCSS & Fluent UI\n');
      const answer = (await ask('  Template [1]: ')).trim().toLowerCase();
      if (answer === '2' || answer === 'frontend' || answer === 'fe') {
        resolvedTemplate = 'frontend';
      } else if (answer === '' || answer === '1' || answer === 'fullstack' || answer === 'fs') {
        resolvedTemplate = 'fullstack';
      } else {
        resolvedTemplate = answer;
      }
    }

    let resolvedRender = typeof render === 'string' && render.trim() ? render.trim().toLowerCase() : '';
    if (resolvedTemplate === 'fullstack' && !resolvedRender) {
      output.write('\n  Select backend hosting & rendering mode:\n');
      output.write('    1) ssr        — Backend serves assets & server-renders .tsx HTML + hydration\n');
      output.write('    2) spa        — Backend serves compiled hashed SPA on a single production port\n');
      output.write('    3) api-only   — Decoupled backend API + separate static frontend build\n');
      const answer = (await ask('  Rendering mode [1]: ')).trim().toLowerCase();
      if (answer === '' || answer === '1' || answer === 'ssr') {
        resolvedRender = 'ssr';
      } else if (answer === '2' || answer === 'spa') {
        resolvedRender = 'spa';
      } else if (answer === '3' || answer === 'api-only' || answer === 'api') {
        resolvedRender = 'api-only';
      } else {
        resolvedRender = answer;
      }
    } else if (resolvedTemplate !== 'fullstack') {
      resolvedRender = 'spa';
    }

    output.write('\n');
    return {
      dir: resolvedDir,
      template: resolvedTemplate,
      render: resolvedRender || 'spa',
      name: resolvedName,
      force,
    };
  } finally {
    rl.close();
  }
}

/**
 * Scaffolds a new zero-dependency Nulweld project (`frontend` or `fullstack` with `ssr` / `spa` / `api-only`).
 */
export async function initProject({
  dir,
  template = 'frontend',
  render = 'spa',
  name = undefined,
  force = false,
  silent = false,
} = {}) {
  if (typeof dir !== 'string' || !dir.trim()) {
    throw new Error('Missing target directory. Usage: nulweld init <dir> [--template frontend|fullstack] [--render ssr|spa|api-only] [--name <pkg>] [--force]');
  }
  if (dir.includes('\0')) {
    throw new Error('Invalid target directory: null bytes are not allowed.');
  }

  const normalizedTemplate = typeof template === 'string' ? template.trim().toLowerCase() : '';
  if (!VALID_INIT_TEMPLATES.includes(normalizedTemplate)) {
    throw new Error(
      `Unknown template "${template}". Supported templates: ${VALID_INIT_TEMPLATES.join(', ')}.`
    );
  }

  const normalizedRender = typeof render === 'string' && render.trim()
    ? render.trim().toLowerCase()
    : 'spa';
  if (!VALID_RENDER_MODES.includes(normalizedRender)) {
    throw new Error(
      `Unknown render mode "${render}". Supported render modes: ${VALID_RENDER_MODES.join(', ')}.`
    );
  }
  if (normalizedTemplate === 'frontend' && normalizedRender !== 'spa') {
    throw new Error(
      `Render mode "${normalizedRender}" is only supported with "--template fullstack". Pass "--template fullstack --render ${normalizedRender}" or omit "--render" for frontend projects.`
    );
  }

  const targetDir = path.resolve(process.cwd(), dir);
  if (fs.existsSync(targetDir)) {
    const stat = fs.statSync(targetDir);
    if (!stat.isDirectory()) {
      throw new Error(`Target path "${targetDir}" already exists and is not a directory.`);
    }
    const existing = fs.readdirSync(targetDir);
    if (existing.length > 0 && !force) {
      throw new Error(
        `Target directory "${targetDir}" already exists and is not empty. Pass --force to overwrite.`
      );
    }
  }

  const pkgName = name !== undefined && name !== null
    ? sanitizePackageName(String(name), { strict: true })
    : sanitizePackageName(path.basename(targetDir), { fallback: 'nulweld-app' });

  const fileMap = normalizedTemplate === 'fullstack'
    ? buildFullstackTemplateFiles(pkgName, normalizedRender)
    : buildFrontendTemplateFiles(pkgName);

  fs.mkdirSync(targetDir, { recursive: true });

  const writtenFiles = [];
  for (const [relPosix, content] of Object.entries(fileMap)) {
    const diskPath = path.join(targetDir, ...relPosix.split('/'));
    fs.mkdirSync(path.dirname(diskPath), { recursive: true });
    fs.writeFileSync(diskPath, content, 'utf8');
    writtenFiles.push(relPosix);
  }
  writtenFiles.sort();

  if (!silent) {
    const modeLabel = normalizedTemplate === 'fullstack' ? `${normalizedTemplate}, ${normalizedRender}` : normalizedTemplate;
    console.log(`\n  Scaffolded Nulweld (${modeLabel}) project "${pkgName}"`);
    console.log(`  Directory: ${targetDir}`);
    console.log(`  Files:     ${writtenFiles.length} (0 external dependencies)`);
    console.log(`  Next steps:`);
    console.log(`    cd ${dir}`);
    if (normalizedTemplate === 'fullstack') {
      console.log(
        `    npx nulweld dev web --api server/main.ts${normalizedRender === 'ssr' ? ' --ssr' : ''} --port 3000 --api-port 4000`,
      );
    } else {
      console.log(`    npx nulweld dev . --port 3000`);
    }
    console.log('');
  }

  return {
    dir: targetDir,
    name: pkgName,
    template: normalizedTemplate,
    render: normalizedTemplate === 'fullstack' ? normalizedRender : 'spa',
    files: writtenFiles,
  };
}
