import { Component, Signal, Computed, inject, signal } from '@nulweld/web';
import { Link } from '@nulweld/router';
import { I18N_TOKEN } from '@nulweld/i18n';
import {
  NcBadge,
  NcButton,
  NcCard,
  NcIcon,
  NcProgressBar,
  NcSlider,
  NcTabs,
  TOAST_TOKEN,
} from '@nulweld/components';
import { SHOWCASE_TAB_TOKEN } from '../data/ui-state.ts';
import { CodeBlock } from '../components/code-block.tsx';
import type { CodeLanguage } from '../components/code-block.tsx';
import { LinkButton } from '../components/link-button.tsx';
import { Reveal, SpotlightCard } from '../components/motion.tsx';
import {
  GitHubIcon,
  NpmIcon,
  GITHUB_REPO_URL,
  NPM_PACKAGE_URL,
  getNpmPackageUrl,
} from '../components/github-icon.tsx';
import { NULWELD_PACKAGES } from '../data/packages.ts';
import type { PackageLayer } from '../data/packages.ts';

const HERO_CLASS_SNIPPET = `import { Component, Signal, Computed } from '@nulweld/web';
import { NcSlider, NcProgressBar } from '@nulweld/components';

@Component()
export class ClusterScaler extends Component {
  @Signal() replicas: number = 6;

  @Computed()
  get rps(): number {
    return this.replicas * 1850;
  }

  render() {
    return (
      <section>
        <NcSlider value={this.replicas} min={1} max={12} showValue onInput={(v) => { this.replicas = v; }} />
        <strong>{this.rps.toLocaleString()} req/s</strong>
        <NcProgressBar value={Math.round((this.replicas / 12) * 100)} showValue />
      </section>
    );
  }
}`;

const HERO_SIGNALS_SNIPPET = `import { signal, computed } from '@nulweld/web';
import { NcSlider, NcProgressBar } from '@nulweld/components';

const replicas = signal(6);
const rps = computed(() => replicas.value * 1850);

export function ClusterScaler() {
  return (
    <section>
      <NcSlider value={replicas} min={1} max={12} showValue onInput={(v) => { replicas.value = v; }} />
      <strong>{rps.value.toLocaleString()} req/s</strong>
      <NcProgressBar value={Math.round((replicas.value / 12) * 100)} showValue />
    </section>
  );
}`;

const SHOWCASE_FRONTEND = `import { Component, Signal, Computed, ErrorBoundary, Show } from '@nulweld/web';
import { NcButton, NcAutocomplete, NcDatepicker } from '@nulweld/components';
import type { CreateReleaseDto } from '@workspace/releases-shared';

@Component()
export class ReleaseWorkbench extends Component {
  @Signal() service: CreateReleaseDto['service'] = 'payments-api';
  @Signal() deployDate: string | null = '2026-07-01';
  @Signal() replicas: CreateReleaseDto['replicas'] = 4;

  @Computed()
  get summary(): string {
    return \`\${this.service} × \${this.replicas} replicas\`;
  }

  render() {
    return (
      <ErrorBoundary fallback={(err, reset) => <NcButton onClick={reset}>Retry: {String(err)}</NcButton>}>
        <NcAutocomplete
          value={this.service}
          options={['payments-api', 'auth-edge', 'billing-worker']}
          onChange={(v) => { this.service = v; }}
        />
        <NcDatepicker value={this.deployDate} onChange={(v) => { this.deployDate = v; }} />
        <Show when={this.replicas > 0}><span>{this.summary}</span></Show>
      </ErrorBoundary>
    );
  }
}`;

const SHOWCASE_DTO = `import {
  IsString, MinLength, IsEmail, IsEnum, ToNumber, IsInt, Min, Max, Trim,
  plainToInstance, validate, classToSchema,
} from '@nulweld/schema';

export const CHANNELS = ['staging', 'canary', 'production'] as const;

export class CreateReleaseDto {
  @Trim() @IsString() @MinLength(3)
  service!: string;

  @Trim() @IsEmail()
  ownerEmail!: string;

  @IsEnum(CHANNELS)
  channel: (typeof CHANNELS)[number] = 'canary';

  @ToNumber() @IsInt() @Min(1) @Max(64)
  replicas: number = 4;
}

// Runs identically in Browser TSX forms AND Node 24 HTTP controllers:
const dto = plainToInstance(CreateReleaseDto, rawPayload);
const errors = await validate(dto);
const jsonSchema = classToSchema(CreateReleaseDto).toJsonSchema();`;

const SHOWCASE_SERVER = `import {
  Controller, Get, Post, Body, UseGuards, AuthGuard, RequirePermissions,
} from '@nulweld/server';
import { CreateReleaseDto } from '@workspace/releases-shared';
import { ReleaseService } from './release.service.ts';

@Controller('/api/releases')
@UseGuards(AuthGuard)
export class ReleasesController {
  constructor(private readonly releases: ReleaseService) {}

  @Get('/')
  list() {
    return this.releases.findRecent();
  }

  @Post('/')
  @RequirePermissions('releases.write')
  create(@Body(CreateReleaseDto) dto: CreateReleaseDto) {
    return this.releases.enqueue(dto);
  }
}`;

const SHOWCASE_ORM = `import {
  Entity, PrimaryGeneratedColumn, Column, Index, ManyToOne, CreateDateColumn,
} from '@nulweld/orm';
import { WorkspaceEntity } from './workspace.entity.ts';

@Entity({ name: 'Release', table: 'releases' })
@Index('idx_releases_channel', ['channel'])
export class ReleaseEntity {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column('varchar', { length: 120, nullable: false })
  service!: string;

  @Column('varchar', { length: 32, default: 'canary' })
  channel!: string;

  @Column('integer', { default: 2 })
  replicas!: number;

  @ManyToOne(() => WorkspaceEntity, (ws) => ws.releases)
  workspace!: WorkspaceEntity;

  @CreateDateColumn()
  createdAt!: Date;
}`;

const SHOWCASE_RPC = `import { createTypedClient } from '@nulweld/http';
import type { CreateReleaseDto } from '@workspace/releases-shared';

export const api = createTypedClient({
  baseUrl: '/api',
  timeoutMs: 8000,
  routes: {
    listReleases: 'GET /releases',
    getRelease: 'GET /releases/:id',
    createRelease: {
      method: 'POST',
      path: '/releases',
      body: {} as CreateReleaseDto,
    },
  },
});

const created = await api.createRelease({
  body: { service: 'payments-api', ownerEmail: 'ops@nulweld.dev', channel: 'canary', replicas: 4 },
});`;

const SHOWCASE_GUARDS = `import {
  Injectable, SetMetadata, ForbiddenException,
  type CanActivate, type ResolveInterceptor, type ExecutionContext,
} from '@nulweld/server';

export const RequireFeature = (flag: string) => SetMetadata('featureFlag', flag);

@Injectable()
export class TenantHeaderGuard implements CanActivate {
  canActivate(ctx: ExecutionContext): boolean {
    const tenantId = ctx.getHeader('x-tenant-id')?.trim();
    if (!tenantId) throw new ForbiddenException('Missing X-Tenant-Id header');
    ctx.tenantId = tenantId;
    return true;
  }
}

export class EnvelopeInterceptor implements ResolveInterceptor {
  async intercept(ctx: ExecutionContext, next: () => Promise<unknown>) {
    const data = await next();
    return data instanceof Response ? data : { data, requestId: ctx.requestId };
  }
}`;

const SHOWCASE_WORKSPACE = `// nulweld.json — apps/ + libs/ monorepo, @workspace/* aliases & boundaries
{
  "workspace": {
    "scope": "workspace",
    "layout": { "appsDir": "apps", "libsDir": "libs", "distDir": "dist" },
    "cache": { "enabled": true, "dir": ".nulweld/cache" },
    "boundaries": {
      "enforce": true,
      "rules": [
        { "sourceTag": "type:lib", "notDependOnLibsWithTags": ["type:app"] },
        { "sourceTag": "runtime:browser", "notDependOnLibsWithTags": ["runtime:node"] },
        { "sourceTag": "runtime:isomorphic", "onlyDependOnLibsWithTags": ["runtime:isomorphic"] }
      ]
    }
  }
}

// libs/releases-shared/project.json — shared by browser apps & Node 24 APIs
{
  "name": "releases-shared",
  "projectType": "library",
  "runtime": "isomorphic",
  "importPath": "@workspace/releases-shared",
  "tags": ["type:lib", "runtime:isomorphic", "scope:releases"]
}`;

interface FlowStage {
  readonly id: string;
  readonly step: string;
  readonly label: string;
  readonly pkg: string;
  readonly runtime: string;
  readonly icon: string;
  readonly guarantee: string;
  readonly file: string;
  readonly language: CodeLanguage;
  readonly code: string;
}

const FLOW_STAGES: readonly FlowStage[] = [
  {
    id: 'ui',
    step: '01',
    label: 'Browser UI',
    pkg: '@nulweld/web + @nulweld/components',
    runtime: 'Browser ESM · Signals',
    icon: 'code',
    guarantee: 'Fine-grained Signal updates, zero VDOM bloat, Runtime SSR + auto-hydration.',
    file: 'web/release-workbench.tsx',
    language: 'tsx',
    code: SHOWCASE_FRONTEND,
  },
  {
    id: 'dto',
    step: '02',
    label: 'Shared Lib DTO',
    pkg: '@workspace/releases-shared · @nulweld/schema',
    runtime: 'Isomorphic · Browser + Node',
    icon: 'shield',
    guarantee: 'Single decorated class in libs/ validates forms in browsers (/libs/*) and payloads on Node 24.',
    file: 'libs/releases-shared/index.ts',
    language: 'ts',
    code: SHOWCASE_DTO,
  },
  {
    id: 'rpc',
    step: '03',
    label: 'Typed RPC',
    pkg: '@nulweld/http',
    runtime: 'Browser · Native fetch',
    icon: 'globe',
    guarantee: 'Zero-dep typed route client with timeouts, interceptors, retries, and AbortSignal.',
    file: 'web/api.ts',
    language: 'ts',
    code: SHOWCASE_RPC,
  },
  {
    id: 'server',
    step: '04',
    label: 'Node 24 Kernel',
    pkg: '@nulweld/server',
    runtime: 'Node 24+ · DI + Pipeline',
    icon: 'server',
    guarantee: 'Guards, Pipes, Interceptors, RFC 9457 errors, Brotli/Gzip, WebSockets, and SSR.',
    file: 'api/releases.controller.ts',
    language: 'ts',
    code: SHOWCASE_SERVER,
  },
  {
    id: 'orm',
    step: '05',
    label: 'Data Mapper ORM',
    pkg: '@nulweld/orm',
    runtime: 'Node 24+ · SQL Drivers',
    icon: 'database',
    guarantee: 'Parameterized SQL, ALS transactions, migrations, and native SQLite/PG/MySQL.',
    file: 'api/release.entity.ts',
    language: 'ts',
    code: SHOWCASE_ORM,
  },
];

const COMPARE_ROWS = [
  {
    dimension: 'External Dependencies',
    nulweld: '0 packages · 0 node_modules · 0 lockfiles',
    typical: '400–1,200+ transitive npm packages',
  },
  {
    dimension: 'TSX, Decorators & SCSS',
    nulweld: 'Built-in zero-dep compilers (instant cold start)',
    typical: 'Vite/Webpack + Babel/SWC + Sass + PostCSS chain',
  },
  {
    dimension: 'Runtime SSR & SEO',
    nulweld: 'Built-in WebAppModule SSR, Head/JSON-LD, sitemap & br/gzip',
    typical: 'Separate meta-framework + plugins + reverse-proxy glue',
  },
  {
    dimension: 'Shared Validation',
    nulweld: 'One isomorphic @nulweld/schema DTO class on client & server',
    typical: 'Duplicated Zod / class-validator / OpenAPI schemas',
  },
  {
    dimension: 'UI Design System',
    nulweld: '38 accessible Nc* components + 775 Light/Dark CSS tokens',
    typical: 'Headless primitives + CSS utility framework + theme wiring',
  },
  {
    dimension: 'Monorepo & Shared Libs',
    nulweld: 'Built-in apps/ + libs/, @workspace/* aliases, boundaries & .nulweld/cache',
    typical: 'Separate Nx/Turborepo + tsconfig paths + bundler aliases + ESLint plugins',
  },
  {
    dimension: 'Operations & AI Tooling',
    nulweld: 'Built-in /__devtools, RBAC /admin, audit & stdio MCP server',
    typical: '4 separate third-party dashboards and custom scripts',
  },
] as const;

const QUICKSTART_COMMANDS = {
  scaffold: 'npx nulweld init my-app --preset fullstack',
  backend: 'npx nulweld init my-api --preset backend',
  workspace: 'npx nulweld g lib shared --runtime isomorphic',
  mcp: 'npx nulweld mcp',
} as const;

const TELEMETRY_WEIGHTS = [0.24, 0.44, 0.34, 0.66, 0.52, 0.80, 0.68, 0.98] as const;

@Component()
class HeroQuickstartBar extends Component {
  private readonly i18n = inject(I18N_TOKEN);
  private readonly toast = inject(TOAST_TOKEN, { optional: true });

  @Signal() quickMode: 'scaffold' | 'backend' | 'workspace' | 'mcp' = 'scaffold';
  @Signal() quickCopied: boolean = false;

  private copyTimer: ReturnType<typeof setTimeout> | null = null;

  onDestroy() {
    if (this.copyTimer !== null) {
      clearTimeout(this.copyTimer);
      this.copyTimer = null;
    }
  }

  private copyQuickCmd = () => {
    const currentCmd = QUICKSTART_COMMANDS[this.quickMode];
    if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      navigator.clipboard.writeText(currentCmd).catch(() => {});
    }
    this.quickCopied = true;
    this.toast?.show({
      title: this.i18n.t('SITE.COPY_TOAST_TITLE'),
      message: currentCmd,
      status: 'success',
      durationMs: 2000,
    });
    if (this.copyTimer !== null) clearTimeout(this.copyTimer);
    this.copyTimer = setTimeout(() => {
      this.quickCopied = false;
      this.copyTimer = null;
    }, 1800);
  };

  render() {
    const { t } = this.i18n;
    const currentCmd = QUICKSTART_COMMANDS[this.quickMode];

    return (
      <div class="nw-quickstart">
        <div class="nw-quickstart-top">
          <span class="nw-quickstart-label">{t('HOME.QUICKSTART_LABEL')}</span>
          <div class="nw-pill-toggle" role="group" aria-label="Quickstart command">
            <button
              type="button"
              class={this.quickMode === 'scaffold' ? 'nw-pill-btn nw-pill-btn--active' : 'nw-pill-btn'}
              aria-pressed={this.quickMode === 'scaffold' ? 'true' : 'false'}
              onClick={() => {
                this.quickMode = 'scaffold';
              }}
            >
              {t('HOME.QUICKSTART_SCAFFOLD')}
            </button>
            <button
              type="button"
              class={this.quickMode === 'backend' ? 'nw-pill-btn nw-pill-btn--active' : 'nw-pill-btn'}
              aria-pressed={this.quickMode === 'backend' ? 'true' : 'false'}
              onClick={() => {
                this.quickMode = 'backend';
              }}
            >
              {t('HOME.QUICKSTART_BACKEND')}
            </button>
            <button
              type="button"
              class={this.quickMode === 'workspace' ? 'nw-pill-btn nw-pill-btn--active' : 'nw-pill-btn'}
              aria-pressed={this.quickMode === 'workspace' ? 'true' : 'false'}
              onClick={() => {
                this.quickMode = 'workspace';
              }}
            >
              {t('HOME.QUICKSTART_WORKSPACE')}
            </button>
            <button
              type="button"
              class={this.quickMode === 'mcp' ? 'nw-pill-btn nw-pill-btn--active' : 'nw-pill-btn'}
              aria-pressed={this.quickMode === 'mcp' ? 'true' : 'false'}
              onClick={() => {
                this.quickMode = 'mcp';
              }}
            >
              {t('HOME.QUICKSTART_MCP')}
            </button>
          </div>
        </div>
        <div class="nw-quickstart-bar">
          <span class="nw-quickstart-prompt" aria-hidden="true">$</span>
          <code key={this.quickMode} class="nw-quickstart-cmd nw-swap-in">{currentCmd}</code>
          <NcButton
            variant="ghost"
            status={this.quickCopied ? 'success' : 'secondary'}
            size="sm"
            onClick={this.copyQuickCmd}
            aria-label={`${t('SITE.COPY')} ${currentCmd}`}
          >
            <NcIcon name={this.quickCopied ? 'checkmark' : 'copy'} size="14px" />
            <span>{this.quickCopied ? t('SITE.COPIED') : t('SITE.COPY')}</span>
          </NcButton>
        </div>
      </div>
    );
  }
}

@Component()
class HeroClusterScaler extends Component {
  private readonly i18n = inject(I18N_TOKEN);

  @Signal() replicas: number = 6;

  @Computed()
  get throughput(): number {
    return this.replicas * 1850;
  }

  @Computed()
  get utilization(): number {
    return Math.min(100, Math.round((this.replicas / 12) * 100));
  }

  render() {
    const { t } = this.i18n;

    return (
      <div class="nw-preview-stage">
        <div class="nw-mini-scaler">
          <div class="nw-mini-scaler-row">
            <div class="nw-mini-scaler-controls">
              <NcButton
                variant="outline"
                status="secondary"
                size="sm"
                iconOnly
                aria-label="Decrease replicas"
                disabled={this.replicas <= 1}
                onClick={() => {
                  if (this.replicas > 1) this.replicas -= 1;
                }}
              >
                <NcIcon name="minus" size="14px" />
              </NcButton>
              <span class="nw-mini-scaler-num">{this.replicas}</span>
              <NcButton
                variant="outline"
                status="secondary"
                size="sm"
                iconOnly
                aria-label="Increase replicas"
                disabled={this.replicas >= 12}
                onClick={() => {
                  if (this.replicas < 12) this.replicas += 1;
                }}
              >
                <NcIcon name="plus" size="14px" />
              </NcButton>
            </div>

            <div class="nw-preview-kpis">
              <div class="nw-preview-kpi">
                <span class="nw-preview-kpi-label">{t('HOME.PREVIEW_THROUGHPUT')}</span>
                <strong class="nw-preview-kpi-val">{this.i18n.formatNumber(this.throughput)} req/s</strong>
              </div>
              <div class="nw-preview-kpi">
                <span class="nw-preview-kpi-label">{t('HOME.PREVIEW_MEMORY')}</span>
                <strong class="nw-preview-kpi-val nw-text-success">0 KB deps</strong>
              </div>
            </div>
          </div>

          {/* Live Reactive Telemetry Bar Visualizer */}
          <div class="nw-sparkline" aria-hidden="true">
            {TELEMETRY_WEIGHTS.map((w, idx) => {
              const hPct = Math.max(12, Math.min(100, Math.round(this.utilization * w + w * 14)));
              return (
                <span
                  key={idx}
                  class="nw-sparkline-bar"
                  style={{ transform: `scaleY(${(hPct / 100).toFixed(3)})` }}
                />
              );
            })}
          </div>

          <NcSlider
            value={this.replicas}
            min={1}
            max={12}
            step={1}
            showValue
            unit=" nodes"
            aria-label={t('HOME.PREVIEW_COUNT_LABEL')}
            onInput={(v: number) => {
              this.replicas = v;
            }}
          />

          <NcProgressBar
            value={this.utilization}
            status={this.utilization >= 100 ? 'success' : 'primary'}
            showValue
          />
        </div>
      </div>
    );
  }
}

@Component()
class HeroWorkbenchCard extends Component {
  private readonly i18n = inject(I18N_TOKEN);

  @Signal() previewMode: 'class' | 'signals' = 'class';

  render() {
    const { t } = this.i18n;

    return (
      <div class="nw-preview-card">
        <div class="nw-preview-card-header">
          <div class="nw-preview-card-title">
            <span class="nw-live-pulse" aria-hidden="true" />
            <span>{t('HOME.PREVIEW_TITLE')}</span>
          </div>
          <div class="nw-pill-toggle" role="group" aria-label="Hero code mode">
            <button
              type="button"
              class={this.previewMode === 'class' ? 'nw-pill-btn nw-pill-btn--active' : 'nw-pill-btn'}
              aria-pressed={this.previewMode === 'class' ? 'true' : 'false'}
              onClick={() => {
                this.previewMode = 'class';
              }}
            >
              {t('HOME.PREVIEW_MODE_CLASS')}
            </button>
            <button
              type="button"
              class={this.previewMode === 'signals' ? 'nw-pill-btn nw-pill-btn--active' : 'nw-pill-btn'}
              aria-pressed={this.previewMode === 'signals' ? 'true' : 'false'}
              onClick={() => {
                this.previewMode = 'signals';
              }}
            >
              {t('HOME.PREVIEW_MODE_HOOKS')}
            </button>
          </div>
        </div>

        <HeroClusterScaler />

        <div key={this.previewMode} class="nw-swap-in">
          <CodeBlock
            compact
            title={this.previewMode === 'class' ? 'cluster-scaler.tsx' : 'cluster-scaler.fn.tsx'}
            language="tsx"
            code={this.previewMode === 'class' ? HERO_CLASS_SNIPPET : HERO_SIGNALS_SNIPPET}
          />
        </div>
      </div>
    );
  }
}

@Component()
class FullStackFlowSection extends Component {
  @Signal() activeFlowId: string = 'ui';

  private readonly flowTablistRef: { current: HTMLElement | null } = { current: null };

  private handleFlowTabKeyDown = (e: KeyboardEvent, idx: number): void => {
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    const len = FLOW_STAGES.length;
    if (len === 0) return;
    let nextIdx = idx;
    if (e.key === 'ArrowRight') nextIdx = (idx + 1) % len;
    else if (e.key === 'ArrowLeft') nextIdx = (idx - 1 + len) % len;
    else if (e.key === 'Home') nextIdx = 0;
    else if (e.key === 'End') nextIdx = len - 1;
    else return;

    if (typeof e.preventDefault === 'function') e.preventDefault();
    const nextStage = FLOW_STAGES[nextIdx];
    this.activeFlowId = nextStage.id;

    const tablistEl = this.flowTablistRef.current;
    if (tablistEl && tablistEl.childNodes) {
      const targetDomId = `nw-flow-tab-${nextStage.id}`;
      const targetBtn = Array.from(tablistEl.childNodes).find(
        (n: any) => n && typeof n.getAttribute === 'function' && n.getAttribute('id') === targetDomId,
      ) as HTMLElement | undefined;
      if (targetBtn && typeof targetBtn.focus === 'function') {
        targetBtn.focus();
      }
    }
  };

  render() {
    const activeStage = FLOW_STAGES.find((s) => s.id === this.activeFlowId) ?? FLOW_STAGES[0];
    const activeStageIndex = FLOW_STAGES.findIndex((s) => s.id === activeStage.id);

    return (
      <div class="nw-flow-shell">
        {/* Visible Animated Signal Pipeline + Interactive Stage Nodes */}
        <div class="nw-flow-track-wrap">
          <div class="nw-flow-pipeline" aria-hidden="true">
            <div class="nw-flow-pipeline-rail">
              <div
                class="nw-flow-pipeline-fill"
                style={{
                  transform: `scaleX(${(activeStageIndex / Math.max(1, FLOW_STAGES.length - 1)).toFixed(4)})`,
                }}
              />
              <span class="nw-flow-packet nw-flow-packet--a" />
              <span class="nw-flow-packet nw-flow-packet--b" />
            </div>
            <div class="nw-flow-waypoints">
              {FLOW_STAGES.map((stage, idx) => {
                const isSelected = stage.id === activeStage.id;
                const isPassed = idx < activeStageIndex;
                return (
                  <span
                    key={stage.id}
                    class={[
                      'nw-flow-waypoint',
                      isSelected ? 'nw-flow-waypoint--active' : '',
                      isPassed ? 'nw-flow-waypoint--passed' : '',
                    ]
                      .filter(Boolean)
                      .join(' ')}
                  />
                );
              })}
            </div>
          </div>

          <div
            ref={this.flowTablistRef}
            class="nw-flow-nodes"
            role="tablist"
            aria-label="Full-stack request lifecycle stages"
          >
            {FLOW_STAGES.map((stage, idx) => {
              const isSelected = stage.id === activeStage.id;
              const isPassed = idx < activeStageIndex;
              return (
                <button
                  key={stage.id}
                  id={`nw-flow-tab-${stage.id}`}
                  type="button"
                  role="tab"
                  aria-selected={isSelected ? 'true' : 'false'}
                  aria-controls="nw-flow-panel"
                  tabindex={isSelected ? 0 : -1}
                  class={[
                    'nw-flow-node',
                    isSelected ? 'nw-flow-node--active' : '',
                    isPassed ? 'nw-flow-node--passed' : '',
                  ]
                    .filter(Boolean)
                    .join(' ')}
                  onClick={() => {
                    this.activeFlowId = stage.id;
                  }}
                  onKeyDown={(e: KeyboardEvent) => {
                    this.handleFlowTabKeyDown(e, idx);
                  }}
                >
                  <span class="nw-flow-node-top">
                    <span class="nw-flow-step">{stage.step}</span>
                    <NcIcon
                      name={stage.icon}
                      size="16px"
                      status={isSelected ? 'primary' : 'secondary'}
                    />
                  </span>
                  <span class="nw-flow-node-title">{stage.label}</span>
                  <span class="nw-flow-node-pkg">{stage.pkg}</span>
                </button>
              );
            })}
          </div>
        </div>

        {/* Synchronized Stage Inspector */}
        <div
          key={activeStage.id}
          id="nw-flow-panel"
          role="tabpanel"
          aria-labelledby={`nw-flow-tab-${activeStage.id}`}
          class="nw-flow-inspector nw-stage-in"
        >
          <div class="nw-flow-inspector-meta">
            <div class="nw-row">
              <NcBadge status="primary" variant="filled" size="sm">{activeStage.step}</NcBadge>
              <NcBadge status="info" variant="outline" size="sm">{activeStage.runtime}</NcBadge>
            </div>
            <h3 class="nw-flow-inspector-title">{activeStage.label} · <code>{activeStage.pkg}</code></h3>
            <p class="nw-flow-inspector-desc">{activeStage.guarantee}</p>
          </div>
          <CodeBlock
            title={activeStage.file}
            language={activeStage.language}
            code={activeStage.code}
          />
        </div>
      </div>
    );
  }
}

@Component()
class ShowcaseSection extends Component {
  private readonly i18n = inject(I18N_TOKEN);
  private readonly injectedShowcaseTab = inject(SHOWCASE_TAB_TOKEN, { optional: true });
  private readonly localShowcaseTab = signal('frontend');

  render() {
    const { t } = this.i18n;
    const showcaseTab = this.injectedShowcaseTab ?? this.localShowcaseTab;

    const showcaseTabs = [
      {
        id: 'frontend',
        label: t('HOME.TAB_FRONTEND'),
        icon: 'code',
        content: () => (
          <CodeBlock title="web/release-workbench.tsx" language="tsx" code={SHOWCASE_FRONTEND} />
        ),
      },
      {
        id: 'dto',
        label: t('HOME.TAB_DTO'),
        icon: 'shield',
        content: () => (
          <CodeBlock title="libs/releases-shared/index.ts" language="ts" code={SHOWCASE_DTO} />
        ),
      },
      {
        id: 'server',
        label: t('HOME.TAB_SERVER'),
        icon: 'server',
        content: () => (
          <CodeBlock title="server/releases.controller.ts" language="ts" code={SHOWCASE_SERVER} />
        ),
      },
      {
        id: 'orm',
        label: t('HOME.TAB_ORM'),
        icon: 'database',
        content: () => (
          <CodeBlock title="server/release.entity.ts" language="ts" code={SHOWCASE_ORM} />
        ),
      },
      {
        id: 'rpc',
        label: t('HOME.TAB_RPC'),
        icon: 'globe',
        content: () => (
          <CodeBlock title="web/api.ts" language="ts" code={SHOWCASE_RPC} />
        ),
      },
      {
        id: 'guards',
        label: t('HOME.TAB_GUARDS'),
        icon: 'shield',
        content: () => (
          <CodeBlock title="server/tenant.guard.ts" language="ts" code={SHOWCASE_GUARDS} />
        ),
      },
      {
        id: 'workspace',
        label: t('HOME.TAB_WORKSPACE'),
        icon: 'layers',
        content: () => (
          <CodeBlock title="nulweld.json + libs/releases-shared/project.json" language="json" code={SHOWCASE_WORKSPACE} />
        ),
      },
    ];

    return (
      <NcCard bordered shadow class="nw-showcase-card">
        <NcTabs
          tabs={showcaseTabs}
          activeId={showcaseTab}
          onChange={(id: string) => {
            showcaseTab.value = id;
          }}
          size="md"
        />
      </NcCard>
    );
  }
}

@Component()
class PackagesGridSection extends Component {
  private readonly i18n = inject(I18N_TOKEN);

  @Signal() pkgFilter: 'all' | PackageLayer = 'all';

  render() {
    const { t } = this.i18n;
    const visiblePackages =
      this.pkgFilter === 'all'
        ? NULWELD_PACKAGES
        : NULWELD_PACKAGES.filter((p) => p.layer === this.pkgFilter);

    return (
      <>
        <div class="nw-section-header nw-section-header--split">
          <div>
            <span class="nw-section-eyebrow">{t('HOME.PKGS_EYEBROW')}</span>
            <h2 class="nw-section-title">{t('HOME.PKGS_TITLE')}</h2>
            <p class="nw-section-sub">{t('HOME.PKGS_SUB')}</p>
          </div>
          <div class="nw-filter-pills" role="group" aria-label="Filter packages by runtime layer">
            {(
              [
                ['all', t('HOME.FILTER_ALL')],
                ['browser', t('HOME.FILTER_BROWSER')],
                ['isomorphic', t('HOME.FILTER_ISOMORPHIC')],
                ['backend', t('HOME.FILTER_BACKEND')],
                ['tooling', t('HOME.FILTER_TOOLING')],
              ] as const
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                class={this.pkgFilter === key ? 'nw-filter-pill nw-filter-pill--active' : 'nw-filter-pill'}
                aria-pressed={this.pkgFilter === key ? 'true' : 'false'}
                onClick={() => {
                  this.pkgFilter = key;
                }}
              >
                {label}
              </button>
            ))}
          </div>
        </div>

        <div class="nw-packages-grid">
          {visiblePackages.map((pkg) => (
            <SpotlightCard
              key={pkg.id}
              class="nw-pkg-card"
            >
              <div class="nw-pkg-card-top">
                <span class="nw-pkg-icon">
                  <NcIcon name={pkg.icon} size="18px" status={pkg.badgeStatus} />
                </span>
                <div class="nw-pkg-card-badges">
                  <NcBadge status={pkg.badgeStatus} variant="outline" size="sm">
                    {pkg.runtime}
                  </NcBadge>
                  <a
                    href={getNpmPackageUrl(pkg.name)}
                    target="_blank"
                    rel="noopener noreferrer"
                    class="nw-pkg-npm-link"
                    aria-label={`View ${pkg.name} on npm`}
                  >
                    <NpmIcon size={12} />
                    <span>{t('SITE.NPM')}</span>
                  </a>
                </div>
              </div>

              <h3 class="nw-pkg-name">
                <Link
                  to={pkg.routeLink || `/docs/${pkg.docSlug}`}
                  class="nw-pkg-name-link nw-stretched-link"
                >
                  {pkg.name}
                </Link>
              </h3>
              <p class="nw-pkg-summary">{pkg.summary}</p>

              <div class="nw-pkg-tags">
                {pkg.highlights.map((hl) => (
                  <span key={hl} class="nw-pkg-tag">{hl}</span>
                ))}
              </div>
            </SpotlightCard>
          ))}
        </div>
      </>
    );
  }
}

@Component()
export class HomePage extends Component {
  private readonly i18n = inject(I18N_TOKEN);
  private readonly heroRef: { current: HTMLElement | null } = { current: null };
  private heroObserver: IntersectionObserver | null = null;

  afterViewInit() {
    const heroEl = this.heroRef.current;
    if (!heroEl || typeof IntersectionObserver === 'undefined') return;
    this.heroObserver = new IntersectionObserver(
      (entries) => {
        const entry = entries[0];
        if (!entry || !heroEl.classList) return;
        heroEl.classList.toggle('nw-hero-section--offscreen', !entry.isIntersecting);
      },
      { threshold: 0 },
    );
    this.heroObserver.observe(heroEl);
  }

  onDestroy() {
    if (this.heroObserver) {
      this.heroObserver.disconnect();
      this.heroObserver = null;
    }
  }

  render() {
    const { t } = this.i18n;

    return (
      <div class="nw-home">
        {/* ── 1. Architectural Editorial Hero ──────────────────────────────── */}
        <section ref={this.heroRef} class="nw-hero-section">
          <div class="nw-hero-backdrop" aria-hidden="true">
            <div class="nw-hero-grid-pattern" />
            <div class="nw-hero-glow nw-hero-glow--primary" />
            <div class="nw-hero-glow nw-hero-glow--secondary" />
          </div>

          <div class="nw-container nw-hero-inner">
            <div class="nw-hero-grid">
              <div class="nw-hero-copy">
                <div class="nw-eyebrow-pill">
                  <span class="nw-eyebrow-dot" aria-hidden="true" />
                  <span>{t('HOME.EYEBROW')}</span>
                </div>

                <h1 class="nw-hero-title">
                  <span>{t('HOME.HERO_TITLE_1')}</span>
                  <span class="nw-hero-title-accent">{t('HOME.HERO_TITLE_2')}</span>
                </h1>

                <p class="nw-hero-subtitle">{t('HOME.HERO_SUBTITLE')}</p>

                <div class="nw-hero-actions">
                  <LinkButton to="/docs/getting-started" variant="filled" status="primary" size="lg">
                    <span>{t('HOME.CTA_GET_STARTED')}</span>
                    <NcIcon name="arrow-forward" size="16px" />
                  </LinkButton>
                  <LinkButton to="/components" variant="outline" status="secondary" size="lg">
                    <NcIcon name="cube" size="16px" />
                    <span>{t('HOME.CTA_COMPONENTS')}</span>
                  </LinkButton>
                  <Link to="/playground" class="nw-hero-text-link">
                    <span>{t('HOME.CTA_PLAYGROUND')}</span>
                    <NcIcon name="chevron-right" size="15px" />
                  </Link>
                  <a
                    href={GITHUB_REPO_URL}
                    target="_blank"
                    rel="noopener noreferrer"
                    class="nw-hero-github-link"
                  >
                    <GitHubIcon size={15} />
                    <NcIcon name="star" size="13px" status="warning" />
                    <span>{t('HOME.CTA_GITHUB_STAR')}</span>
                  </a>
                  <a
                    href={NPM_PACKAGE_URL}
                    target="_blank"
                    rel="noopener noreferrer"
                    class="nw-hero-npm-link"
                  >
                    <NpmIcon size={15} />
                    <span>{t('HOME.CTA_NPM')}</span>
                  </a>
                </div>

                {/* Copyable CLI Quickstart Command Bar (isolated reactive island) */}
                <HeroQuickstartBar />
              </div>

              {/* Live Interactive Hero Workbench Card (isolated reactive island) */}
              <div class="nw-hero-preview">
                <HeroWorkbenchCard />
              </div>
            </div>

            {/* ── Proof Metrics Strip ──────────────────────────────────────── */}
            <div class="nw-metrics-grid">
              <div class="nw-metric-card nw-metric-card--success">
                <div class="nw-metric-value nw-text-success">{t('HOME.METRIC_DEPS_VALUE')}</div>
                <div class="nw-metric-label">{t('HOME.METRIC_DEPS_LABEL')}</div>
                <div class="nw-metric-sub">{t('HOME.METRIC_DEPS_SUB')}</div>
              </div>
              <div class="nw-metric-card">
                <div class="nw-metric-value">{t('HOME.METRIC_PKGS_VALUE')}</div>
                <div class="nw-metric-label">{t('HOME.METRIC_PKGS_LABEL')}</div>
                <div class="nw-metric-sub">{t('HOME.METRIC_PKGS_SUB')}</div>
              </div>
              <div class="nw-metric-card nw-metric-card--primary">
                <div class="nw-metric-value nw-text-primary">{t('HOME.METRIC_UI_VALUE')}</div>
                <div class="nw-metric-label">{t('HOME.METRIC_UI_LABEL')}</div>
                <div class="nw-metric-sub">{t('HOME.METRIC_UI_SUB')}</div>
              </div>
              <div class="nw-metric-card">
                <div class="nw-metric-value">{t('HOME.METRIC_NODE_VALUE')}</div>
                <div class="nw-metric-label">{t('HOME.METRIC_NODE_LABEL')}</div>
                <div class="nw-metric-sub">{t('HOME.METRIC_NODE_SUB')}</div>
              </div>
            </div>
          </div>
        </section>

        {/* ── 2. Interactive Animated Full-Stack Lifecycle Flow ────────────── */}
        <section class="nw-section nw-section--flow">
          <div class="nw-container">
            <Reveal>
              <div class="nw-section-header">
                <span class="nw-section-eyebrow">{t('HOME.FLOW_EYEBROW')}</span>
                <h2 class="nw-section-title">{t('HOME.FLOW_TITLE')}</h2>
                <p class="nw-section-sub">{t('HOME.FLOW_SUB')}</p>
              </div>

              <FullStackFlowSection />
            </Reveal>
          </div>
        </section>

        {/* ── 3. Asymmetric Bento Capabilities Grid ────────────────────────── */}
        <section class="nw-section nw-section--alt">
          <div class="nw-container">
            <Reveal>
              <div class="nw-section-header">
                <span class="nw-section-eyebrow">{t('HOME.BENTO_EYEBROW')}</span>
                <h2 class="nw-section-title">{t('HOME.BENTO_TITLE')}</h2>
                <p class="nw-section-sub">{t('HOME.BENTO_SUB')}</p>
              </div>

              <div class="nw-bento-grid">
                {/* Tile 1: Zero node_modules visual proof (7 cols) */}
                <SpotlightCard class="nw-bento-tile nw-bento-tile--wide">
                  <div class="nw-bento-head">
                    <span class="nw-bento-icon"><NcIcon name="shield" size="20px" status="success" /></span>
                    <NcBadge status="success" variant="outline" size="sm">0 External Deps</NcBadge>
                  </div>
                  <h3 class="nw-bento-title">Zero <code>node_modules</code>. Zero Supply-Chain Drag.</h3>
                  <p class="nw-bento-desc">
                    No postinstall scripts, no lockfile churn, and no transitive vulnerability avalanches. Every byte runs directly on browser standards and Node 24+ built-ins.
                  </p>
                  <div class="nw-bento-bars" aria-label="Dependency footprint comparison">
                    <div class="nw-bento-bar-row">
                      <span class="nw-bento-bar-label">Nulweld Full-Stack</span>
                      <div class="nw-bento-bar-track">
                        <div class="nw-bento-bar-fill nw-bento-bar-fill--zero" />
                      </div>
                      <span class="nw-bento-bar-val nw-text-success">0 deps · 0 MB</span>
                    </div>
                    <div class="nw-bento-bar-row">
                      <span class="nw-bento-bar-label">Typical Stack</span>
                      <div class="nw-bento-bar-track">
                        <div class="nw-bento-bar-fill nw-bento-bar-fill--heavy" />
                      </div>
                      <span class="nw-bento-bar-val">680+ deps · 420 MB</span>
                    </div>
                  </div>
                </SpotlightCard>

                {/* Tile 2: Runtime SSR + SEO by Default (5 cols) */}
                <SpotlightCard class="nw-bento-tile nw-bento-tile--narrow">
                  <div class="nw-bento-head">
                    <span class="nw-bento-icon"><NcIcon name="zap" size="20px" status="primary" /></span>
                    <NcBadge status="primary" variant="outline" size="sm">Built-In SSR</NcBadge>
                  </div>
                  <h3 class="nw-bento-title">Runtime SSR, SEO &amp; Brotli Out of the Box</h3>
                  <p class="nw-bento-desc">
                    <code>app.renderDocument()</code>, <code>createHead()</code>, JSON-LD, <code>sitemap.xml</code>, <code>robots.txt</code>, and <code>br</code>/<code>gzip</code> compression ship as framework defaults.
                  </p>
                  <div class="nw-bento-pills">
                    <span class="nw-bento-chip">renderDocument()</span>
                    <span class="nw-bento-chip">hydrate: &apos;auto&apos;</span>
                    <span class="nw-bento-chip">createHead()</span>
                    <span class="nw-bento-chip">compress() br/gzip</span>
                    <span class="nw-bento-chip">ETag SWR Cache</span>
                  </div>
                </SpotlightCard>

                {/* Tile 3: 38 Fluent Components + 775 Tokens (5 cols) */}
                <SpotlightCard class="nw-bento-tile nw-bento-tile--narrow">
                  <div class="nw-bento-head">
                    <span class="nw-bento-icon"><NcIcon name="palette" size="20px" status="info" /></span>
                    <NcBadge status="info" variant="outline" size="sm">775 Tokens</NcBadge>
                  </div>
                  <h3 class="nw-bento-title">38 Accessible Fluent <code>Nc*</code> Components</h3>
                  <p class="nw-bento-desc">
                    Drawers, Popovers, Autocomplete, Datepickers, Trees, Virtual Scroll, and Tables styled in <code>@layer nc.*</code> with WCAG AA+ Dark &amp; Light parity.
                  </p>
                  <div class="nw-bento-swatches" aria-hidden="true">
                    <span class="nw-swatch nw-swatch--primary" />
                    <span class="nw-swatch nw-swatch--info" />
                    <span class="nw-swatch nw-swatch--success" />
                    <span class="nw-swatch nw-swatch--warning" />
                    <span class="nw-swatch nw-swatch--danger" />
                    <span class="nw-swatch nw-swatch--surface" />
                  </div>
                </SpotlightCard>

                {/* Tile 4: DevTools, RBAC Admin & Native MCP (7 cols) */}
                <SpotlightCard class="nw-bento-tile nw-bento-tile--wide">
                  <div class="nw-bento-head">
                    <span class="nw-bento-icon"><NcIcon name="terminal" size="20px" status="warning" /></span>
                    <NcBadge status="warning" variant="outline" size="sm">Ops &amp; AI Native</NcBadge>
                  </div>
                  <h3 class="nw-bento-title">Drop-In DevTools, RBAC Admin &amp; Built-In MCP Server</h3>
                  <p class="nw-bento-desc">
                    Inspect live routes, ORM entity graphs, and DI modules at <code>/__devtools</code>, manage records safely at <code>/admin</code>, and give AI coding agents live workspace context via <code>nulweld mcp</code>.
                  </p>
                  <div class="nw-bento-terminal">
                    <div class="nw-bento-term-line">
                      <span class="nw-quickstart-prompt">$</span>
                      <span>nulweld audit --json</span>
                      <span class="nw-bento-term-ok">PASS · 0 external deps · 0 leaks</span>
                    </div>
                    <div class="nw-bento-term-line">
                      <span class="nw-quickstart-prompt">$</span>
                      <span>nulweld mcp</span>
                      <span class="nw-bento-term-info">stdio ready · 7 workspace tools</span>
                    </div>
                  </div>
                </SpotlightCard>

                {/* Tile 5: Nx-Class Workspace, Shared Libs & Strict Boundaries (7 cols) */}
                <SpotlightCard to="/docs/workspace-monorepo" class="nw-bento-tile nw-bento-tile--wide">
                  <div class="nw-bento-head">
                    <span class="nw-bento-icon"><NcIcon name="layers" size="20px" status="primary" /></span>
                    <NcBadge status="primary" variant="outline" size="sm">Workspace &amp; Shared Libs</NcBadge>
                  </div>
                  <h3 class="nw-bento-title">Monorepo <code>apps/</code> + <code>libs/</code>, Shared Libraries &amp; Boundaries</h3>
                  <p class="nw-bento-desc">
                    Structure multi-app repositories with zero-config <code>@workspace/*</code> import maps, <code>isomorphic</code> / <code>browser</code> / <code>node</code> runtime boundaries, content-addressed <code>.nulweld/cache</code>, and <code>affected</code> task graphs.
                  </p>
                  <div class="nw-bento-terminal">
                    <div class="nw-bento-term-line">
                      <span class="nw-quickstart-prompt">$</span>
                      <span>nulweld g lib erp-shared --runtime isomorphic</span>
                      <span class="nw-bento-term-info">@workspace/erp-shared</span>
                    </div>
                    <div class="nw-bento-term-line">
                      <span class="nw-quickstart-prompt">$</span>
                      <span>nulweld affected -t test --base main</span>
                      <span class="nw-bento-term-ok">CACHED · .nulweld/cache</span>
                    </div>
                  </div>
                </SpotlightCard>

                {/* Tile 6: Standalone Node 24 Backend & ORM (5 cols) */}
                <SpotlightCard to="/docs/server-kernel" class="nw-bento-tile nw-bento-tile--narrow">
                  <div class="nw-bento-head">
                    <span class="nw-bento-icon"><NcIcon name="server" size="20px" status="warning" /></span>
                    <NcBadge status="warning" variant="outline" size="sm">Standalone Backend</NcBadge>
                  </div>
                  <h3 class="nw-bento-title">NestJS-Grade Node 24 Backend &amp; ORM</h3>
                  <p class="nw-bento-desc">
                    Ship API-only services with <code>--preset backend</code> — strict DI modules, <code>RequestContext</code> ALS, JWT/RBAC, native RFC 6455 WebSockets, and SQLite/PG/MySQL drivers.
                  </p>
                  <div class="nw-bento-pills">
                    <span class="nw-bento-chip">--preset backend</span>
                    <span class="nw-bento-chip">@Controller</span>
                    <span class="nw-bento-chip">Scope.REQUEST</span>
                    <span class="nw-bento-chip">DataSource</span>
                    <span class="nw-bento-chip">nulweld server</span>
                  </div>
                </SpotlightCard>
              </div>
            </Reveal>
          </div>
        </section>

        {/* ── 4. Tabbed End-to-End Full-Stack Code Showcase ────────────────── */}
        <section class="nw-section">
          <div class="nw-container">
            <Reveal>
              <div class="nw-section-header">
                <span class="nw-section-eyebrow">{t('HOME.SHOWCASE_EYEBROW')}</span>
                <h2 class="nw-section-title">{t('HOME.SHOWCASE_TITLE')}</h2>
                <p class="nw-section-sub">{t('HOME.SHOWCASE_SUB')}</p>
              </div>

              <ShowcaseSection />
            </Reveal>
          </div>
        </section>

        {/* ── 5. Zero-Dependency Architectural Comparison Matrix ───────────── */}
        <section class="nw-section nw-section--alt">
          <div class="nw-container">
            <Reveal>
              <div class="nw-section-header">
                <span class="nw-section-eyebrow">{t('HOME.COMPARE_EYEBROW')}</span>
                <h2 class="nw-section-title">{t('HOME.COMPARE_TITLE')}</h2>
                <p class="nw-section-sub">{t('HOME.COMPARE_SUB')}</p>
              </div>

              <div class="nw-compare-wrap">
                <table class="nw-compare-table">
                  <thead>
                    <tr>
                      <th scope="col">Capability</th>
                      <th scope="col" class="nw-compare-col-nw">Nulweld</th>
                      <th scope="col">Typical Assembled Stack</th>
                    </tr>
                  </thead>
                  <tbody>
                    {COMPARE_ROWS.map((row) => (
                      <tr key={row.dimension}>
                        <th scope="row" class="nw-compare-dim">{row.dimension}</th>
                        <td class="nw-compare-nw">
                          <span class="nw-compare-check" aria-hidden="true">
                            <NcIcon name="checkmark" size="14px" status="success" />
                          </span>
                          <span>{row.nulweld}</span>
                        </td>
                        <td class="nw-compare-other">{row.typical}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </Reveal>
          </div>
        </section>

        {/* ── 6. 12-Package Modular Architecture Grid ──────────────────────── */}
        <section class="nw-section">
          <div class="nw-container">
            <Reveal>
              <PackagesGridSection />
            </Reveal>
          </div>
        </section>

        {/* ── 7. Production Pillars & Editorial Closing CTA ────────────────── */}
        <section class="nw-section nw-section--alt">
          <div class="nw-container">
            <Reveal>
              <div class="nw-section-header">
                <span class="nw-section-eyebrow">{t('HOME.PILLARS_EYEBROW')}</span>
                <h2 class="nw-section-title">{t('HOME.PILLARS_TITLE')}</h2>
              </div>

              <div class="nw-pillars-grid">
                <SpotlightCard class="nw-pillar-card">
                  <span class="nw-pillar-icon"><NcIcon name="terminal" size="20px" status="primary" /></span>
                  <h3 class="nw-pillar-title">{t('HOME.PILLAR_1_TITLE')}</h3>
                  <p class="nw-pillar-desc">{t('HOME.PILLAR_1_DESC')}</p>
                </SpotlightCard>
                <SpotlightCard class="nw-pillar-card">
                  <span class="nw-pillar-icon"><NcIcon name="palette" size="20px" status="info" /></span>
                  <h3 class="nw-pillar-title">{t('HOME.PILLAR_2_TITLE')}</h3>
                  <p class="nw-pillar-desc">{t('HOME.PILLAR_2_DESC')}</p>
                </SpotlightCard>
                <SpotlightCard class="nw-pillar-card">
                  <span class="nw-pillar-icon"><NcIcon name="shield" size="20px" status="success" /></span>
                  <h3 class="nw-pillar-title">{t('HOME.PILLAR_3_TITLE')}</h3>
                  <p class="nw-pillar-desc">{t('HOME.PILLAR_3_DESC')}</p>
                </SpotlightCard>
                <SpotlightCard class="nw-pillar-card">
                  <span class="nw-pillar-icon"><NcIcon name="layers" size="20px" status="warning" /></span>
                  <h3 class="nw-pillar-title">{t('HOME.PILLAR_4_TITLE')}</h3>
                  <p class="nw-pillar-desc">{t('HOME.PILLAR_4_DESC')}</p>
                </SpotlightCard>
              </div>

              <div class="nw-cta-banner">
                <div class="nw-cta-banner-copy">
                  <h2 class="nw-cta-banner-title">{t('HOME.CTA_BANNER_TITLE')}</h2>
                  <p class="nw-cta-banner-sub">{t('HOME.CTA_BANNER_SUB')}</p>
                </div>
                <div class="nw-cta-banner-actions">
                  <LinkButton to="/docs/getting-started" variant="filled" status="primary" size="md">
                    <span>{t('HOME.CTA_GET_STARTED')}</span>
                    <NcIcon name="arrow-forward" size="15px" />
                  </LinkButton>
                  <a
                    href={GITHUB_REPO_URL}
                    target="_blank"
                    rel="noopener noreferrer"
                    ncButton=""
                    class="nc-button nc-button-outline nc-button-primary nc-button-md nw-github-cta"
                  >
                    <GitHubIcon size={15} />
                    <NcIcon name="star" size="14px" status="warning" />
                    <span>{t('HOME.CTA_BANNER_STAR')}</span>
                  </a>
                  <a
                    href={NPM_PACKAGE_URL}
                    target="_blank"
                    rel="noopener noreferrer"
                    ncButton=""
                    class="nc-button nc-button-outline nc-button-secondary nc-button-md nw-npm-cta"
                  >
                    <NpmIcon size={15} />
                    <span>{t('HOME.CTA_BANNER_NPM')}</span>
                  </a>
                  <LinkButton to="/components" variant="outline" status="secondary" size="md">
                    {t('HOME.CTA_COMPONENTS')}
                  </LinkButton>
                  <LinkButton to="/playground" variant="ghost" status="primary" size="md">
                    {t('HOME.CTA_PLAYGROUND')}
                  </LinkButton>
                </div>
              </div>
            </Reveal>
          </div>
        </section>
      </div>
    );
  }
}

export default HomePage;
