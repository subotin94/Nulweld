import { Component, Signal, Computed, inject, signal } from '@nulweld/web';
import { Link } from '@nulweld/router';
import { I18N_TOKEN } from '@nulweld/i18n';
import {
  RcBadge,
  RcButton,
  RcCard,
  RcIcon,
  RcProgressBar,
  RcSlider,
  RcTabs,
  TOAST_TOKEN,
} from '@nulweld/ui';
import { SHOWCASE_TAB_TOKEN } from '../data/ui-state.ts';
import { CodeBlock } from '../components/code-block.tsx';
import { LinkButton } from '../components/link-button.tsx';
import { ReactiveScalerCard } from '../components/live-demos.tsx';
import { NULWELD_PACKAGES } from '../data/packages.ts';
import type { PackageLayer } from '../data/packages.ts';

const HERO_SIGNALS_SNIPPET = `import { signal, computed } from '@nulweld/web';
import { RcSlider, RcProgressBar } from '@nulweld/ui';

const replicas = signal(6);
const rps = computed(() => replicas.value * 1850);

export function ClusterScaler() {
  return (
    <section>
      <RcSlider value={replicas} min={1} max={12} showValue onInput={(v) => { replicas.value = v; }} />
      <strong>{rps.value.toLocaleString()} req/s</strong>
      <RcProgressBar
        value={Math.round((replicas.value / 12) * 100)}
        showValue
      />
    </section>
  );
}`;

const HERO_CLASS_SNIPPET = `import { Component, Signal, Computed } from '@nulweld/web';
import { RcButton, RcProgressBar } from '@nulweld/ui';

@Component()
export class ReactiveScalerCard extends Component {
  @Signal() replicas: number = 6;

  @Computed()
  get rps(): number {
    return this.replicas * 1850;
  }

  render() {
    return (
      <RcButton onClick={() => this.replicas++}>
        Scale ({this.replicas}) · {this.rps} req/s
      </RcButton>
    );
  }
}`;

const SHOWCASE_FRONTEND = `import { Component, Signal, Computed, ErrorBoundary, Show } from '@nulweld/web';
import { RcButton, RcAutocomplete, RcDatepicker } from '@nulweld/ui';
import { ReleaseDto } from '../shared/release.dto.ts';

@Component()
export class ReleaseWorkbench extends Component {
  @Signal() service: string = 'payments-api';
  @Signal() deployDate: string | null = '2026-07-01';
  @Signal() replicas: number = 4;

  @Computed()
  get summary(): string {
    return \`\${this.service} × \${this.replicas} replicas\`;
  }

  render() {
    return (
      <ErrorBoundary fallback={(err, reset) => <RcButton onClick={reset}>Retry: {String(err)}</RcButton>}>
        <RcAutocomplete
          value={this.service}
          options={['payments-api', 'auth-edge', 'billing-worker']}
          onChange={(v) => { this.service = v; }}
        />
        <RcDatepicker value={this.deployDate} onChange={(v) => { this.deployDate = v; }} />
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
  Controller, Get, Post, Body, Param, UseGuards, AuthGuard, RequirePermissions,
} from '@nulweld/server';
import { CreateReleaseDto } from '../shared/release.dto.ts';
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
import type { CreateReleaseDto } from '../shared/release.dto.ts';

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
  Injectable, SetMetadata, ForbiddenException, inject, ConfigService,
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

const QUICKSTART_COMMANDS = {
  scaffold: 'npx nulweld init my-app --preset fullstack',
  demo: 'npm start',
} as const;

@Component()
export class HomePage extends Component {
  private readonly i18n = inject(I18N_TOKEN);
  private readonly toast = inject(TOAST_TOKEN, { optional: true });
  private readonly injectedShowcaseTab = inject(SHOWCASE_TAB_TOKEN, { optional: true });
  private readonly localShowcaseTab = signal('frontend');

  @Signal() quickMode: 'scaffold' | 'demo' = 'scaffold';
  @Signal() quickCopied: boolean = false;
  @Signal() previewMode: 'signals' | 'class' = 'signals';
  @Signal() replicas: number = 6;
  @Signal() pkgFilter: 'all' | PackageLayer = 'all';

  private copyTimer: ReturnType<typeof setTimeout> | null = null;

  @Computed()
  get throughput(): number {
    return this.replicas * 1850;
  }

  @Computed()
  get utilization(): number {
    return Math.min(100, Math.round((this.replicas / 12) * 100));
  }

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
    const showcaseTab = this.injectedShowcaseTab ?? this.localShowcaseTab;
    const currentCmd = QUICKSTART_COMMANDS[this.quickMode];
    const visiblePackages =
      this.pkgFilter === 'all'
        ? NULWELD_PACKAGES
        : NULWELD_PACKAGES.filter((p) => p.layer === this.pkgFilter);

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
          <CodeBlock title="shared/release.dto.ts" language="ts" code={SHOWCASE_DTO} />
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
    ];

    return (
      <div class="nw-home">
        {/* ── Hero Section ─────────────────────────────────────────────────── */}
        <section class="nw-hero-section">
          <div class="nw-container">
            <div class="nw-hero-grid">
              <div class="nw-hero-copy">
                <div class="nw-eyebrow-pill">
                  <RcIcon name="zap" size="14px" status="primary" />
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
                    <RcIcon name="arrow-forward" size="16px" />
                  </LinkButton>
                  <LinkButton to="/components" variant="outline" status="secondary" size="lg">
                    <RcIcon name="cube" size="16px" />
                    <span>{t('HOME.CTA_COMPONENTS')}</span>
                  </LinkButton>
                  <Link to="/playground" class="nw-hero-text-link">
                    <span>{t('HOME.CTA_PLAYGROUND')}</span>
                    <RcIcon name="chevron-right" size="15px" />
                  </Link>
                </div>

                {/* Copyable CLI quickstart pill */}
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
                        class={this.quickMode === 'demo' ? 'nw-pill-btn nw-pill-btn--active' : 'nw-pill-btn'}
                        aria-pressed={this.quickMode === 'demo' ? 'true' : 'false'}
                        onClick={() => {
                          this.quickMode = 'demo';
                        }}
                      >
                        {t('HOME.QUICKSTART_DEMO')}
                      </button>
                    </div>
                  </div>
                  <div class="nw-quickstart-bar">
                    <span class="nw-quickstart-prompt" aria-hidden="true">$</span>
                    <code class="nw-quickstart-cmd">{currentCmd}</code>
                    <RcButton
                      variant="ghost"
                      status="secondary"
                      size="sm"
                      onClick={this.copyQuickCmd}
                      aria-label={`${t('SITE.COPY')} ${currentCmd}`}
                    >
                      <RcIcon name={this.quickCopied ? 'checkmark' : 'copy'} size="14px" />
                      <span>{this.quickCopied ? t('SITE.COPIED') : t('SITE.COPY')}</span>
                    </RcButton>
                  </div>
                </div>
              </div>

              {/* Live Interactive Hero Preview Card */}
              <div class="nw-hero-preview">
                <div class="nw-preview-card">
                  <div class="nw-preview-card-header">
                    <div class="nw-preview-card-title">
                      <RcIcon name="code" size="16px" status="primary" />
                      <span>{t('HOME.PREVIEW_TITLE')}</span>
                    </div>
                    <div class="nw-pill-toggle" role="group" aria-label="Hero code mode">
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
                    </div>
                  </div>

                  <div class="nw-preview-stage">
                    {this.previewMode === 'class' ? (
                      <ReactiveScalerCard compact />
                    ) : (
                      <div class="nw-mini-scaler">
                        <div class="nw-mini-scaler-row">
                          <div class="nw-mini-scaler-controls">
                            <RcButton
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
                              <RcIcon name="minus" size="14px" />
                            </RcButton>
                            <span class="nw-mini-scaler-num">{this.replicas}</span>
                            <RcButton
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
                              <RcIcon name="plus" size="14px" />
                            </RcButton>
                          </div>

                          <div class="nw-preview-kpis">
                            <div class="nw-preview-kpi">
                              <span class="nw-preview-kpi-label">{t('HOME.PREVIEW_THROUGHPUT')}</span>
                              <strong class="nw-preview-kpi-val">{this.throughput.toLocaleString()} req/s</strong>
                            </div>
                            <div class="nw-preview-kpi">
                              <span class="nw-preview-kpi-label">{t('HOME.PREVIEW_MEMORY')}</span>
                              <strong class="nw-preview-kpi-val nw-text-success">0 KB deps</strong>
                            </div>
                          </div>
                        </div>

                        <RcSlider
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

                        <RcProgressBar
                          value={this.utilization}
                          status={this.utilization >= 100 ? 'success' : 'primary'}
                          showValue
                        />
                      </div>
                    )}
                  </div>

                  <CodeBlock
                    compact
                    title={this.previewMode === 'signals' ? 'cluster-scaler.tsx' : 'reactive-scaler.tsx'}
                    language="tsx"
                    code={this.previewMode === 'signals' ? HERO_SIGNALS_SNIPPET : HERO_CLASS_SNIPPET}
                  />
                </div>
              </div>
            </div>

            {/* ── Purity & Scale Metrics Strip ─────────────────────────────── */}
            <div class="nw-metrics-grid">
              <div class="nw-metric-card">
                <div class="nw-metric-value nw-text-success">{t('HOME.METRIC_DEPS_VALUE')}</div>
                <div class="nw-metric-label">{t('HOME.METRIC_DEPS_LABEL')}</div>
                <div class="nw-metric-sub">{t('HOME.METRIC_DEPS_SUB')}</div>
              </div>
              <div class="nw-metric-card">
                <div class="nw-metric-value">{t('HOME.METRIC_PKGS_VALUE')}</div>
                <div class="nw-metric-label">{t('HOME.METRIC_PKGS_LABEL')}</div>
                <div class="nw-metric-sub">{t('HOME.METRIC_PKGS_SUB')}</div>
              </div>
              <div class="nw-metric-card">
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

        {/* ── Tabbed End-to-End Full-Stack Code Showcase ───────────────────── */}
        <section class="nw-section">
          <div class="nw-container">
            <div class="nw-section-header">
              <span class="nw-section-eyebrow">{t('HOME.SHOWCASE_EYEBROW')}</span>
              <h2 class="nw-section-title">{t('HOME.SHOWCASE_TITLE')}</h2>
              <p class="nw-section-sub">{t('HOME.SHOWCASE_SUB')}</p>
            </div>

            <RcCard bordered shadow class="nw-showcase-card">
              <RcTabs
                tabs={showcaseTabs}
                activeId={showcaseTab}
                onChange={(id: string) => {
                  showcaseTab.value = id;
                }}
                size="md"
              />
            </RcCard>
          </div>
        </section>

        {/* ── 12-Package Modular Architecture Grid ─────────────────────────── */}
        <section class="nw-section nw-section--alt">
          <div class="nw-container">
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
                <Link
                  key={pkg.id}
                  to={pkg.routeLink || `/docs/${pkg.docSlug}`}
                  class="nw-pkg-card"
                >
                  <div class="nw-pkg-card-top">
                    <span class="nw-pkg-icon">
                      <RcIcon name={pkg.icon} size="18px" status={pkg.badgeStatus} />
                    </span>
                    <RcBadge status={pkg.badgeStatus} variant="outline" size="sm">
                      {pkg.runtime}
                    </RcBadge>
                  </div>

                  <h3 class="nw-pkg-name">{pkg.name}</h3>
                  <p class="nw-pkg-summary">{pkg.summary}</p>

                  <div class="nw-pkg-tags">
                    {pkg.highlights.map((hl) => (
                      <span key={hl} class="nw-pkg-tag">{hl}</span>
                    ))}
                  </div>
                </Link>
              ))}
            </div>
          </div>
        </section>

        {/* ── Production Pillars & Security ────────────────────────────────── */}
        <section class="nw-section">
          <div class="nw-container">
            <div class="nw-section-header">
              <span class="nw-section-eyebrow">{t('HOME.PILLARS_EYEBROW')}</span>
              <h2 class="nw-section-title">{t('HOME.PILLARS_TITLE')}</h2>
            </div>

            <div class="nw-pillars-grid">
              <div class="nw-pillar-card">
                <span class="nw-pillar-icon"><RcIcon name="terminal" size="20px" status="primary" /></span>
                <h3 class="nw-pillar-title">{t('HOME.PILLAR_1_TITLE')}</h3>
                <p class="nw-pillar-desc">{t('HOME.PILLAR_1_DESC')}</p>
              </div>
              <div class="nw-pillar-card">
                <span class="nw-pillar-icon"><RcIcon name="palette" size="20px" status="info" /></span>
                <h3 class="nw-pillar-title">{t('HOME.PILLAR_2_TITLE')}</h3>
                <p class="nw-pillar-desc">{t('HOME.PILLAR_2_DESC')}</p>
              </div>
              <div class="nw-pillar-card">
                <span class="nw-pillar-icon"><RcIcon name="shield" size="20px" status="success" /></span>
                <h3 class="nw-pillar-title">{t('HOME.PILLAR_3_TITLE')}</h3>
                <p class="nw-pillar-desc">{t('HOME.PILLAR_3_DESC')}</p>
              </div>
              <div class="nw-pillar-card">
                <span class="nw-pillar-icon"><RcIcon name="layers" size="20px" status="warning" /></span>
                <h3 class="nw-pillar-title">{t('HOME.PILLAR_4_TITLE')}</h3>
                <p class="nw-pillar-desc">{t('HOME.PILLAR_4_DESC')}</p>
              </div>
            </div>

            <div class="nw-cta-banner">
              <div class="nw-cta-banner-copy">
                <h2 class="nw-cta-banner-title">{t('HOME.CTA_BANNER_TITLE')}</h2>
                <p class="nw-cta-banner-sub">{t('HOME.CTA_BANNER_SUB')}</p>
              </div>
              <div class="nw-cta-banner-actions">
                <LinkButton to="/docs/getting-started" variant="filled" status="primary" size="md">
                  {t('HOME.CTA_GET_STARTED')}
                </LinkButton>
                <LinkButton to="/components" variant="outline" status="secondary" size="md">
                  {t('HOME.CTA_COMPONENTS')}
                </LinkButton>
                <LinkButton to="/playground" variant="ghost" status="primary" size="md">
                  {t('HOME.CTA_PLAYGROUND')}
                </LinkButton>
              </div>
            </div>
          </div>
        </section>
      </div>
    );
  }
}

export default HomePage;
