import {
  Component,
  Signal,
  Computed,
  ErrorBoundary,
  Show,
  For,
  createContext,
  getContext,
  createId,
  inject,
} from '@nulweld/web';
import { I18N_TOKEN } from '@nulweld/i18n';
import {
  IsEmail,
  IsEnum,
  IsInt,
  IsString,
  Max,
  Min,
  MinLength,
  ToNumber,
  Trim,
  plainToInstance,
  validate,
  s,
} from '@nulweld/schema';
import {
  NcAlert,
  NcBadge,
  NcButton,
  NcCard,
  NcField,
  NcIcon,
  NcInput,
  NcProgressBar,
  NcSelect,
  NcSlider,
  NcToggle,
  NcDivider,
  DIALOG_TOKEN,
  TOAST_TOKEN,
} from '@nulweld/components';
import { CodeBlock } from './code-block.tsx';
import type { DocDemoId } from '../data/docs.ts';

// ---------------------------------------------------------------------------
// 1. Real Decorated @Component Class + Signals Mini-Demo
// ---------------------------------------------------------------------------

@Component()
export class ReactiveScalerCard extends Component<{ compact?: boolean }> {
  private readonly i18n = inject(I18N_TOKEN);
  @Signal() replicas: number = 6;

  @Computed()
  get rps(): number {
    return this.replicas * 1850;
  }

  @Computed()
  get utilization(): number {
    return Math.min(100, Math.round((this.replicas / 12) * 100));
  }

  render() {
    const status = this.utilization >= 100 ? 'success' : 'primary';
    return (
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
                if (this.replicas > 1) this.replicas--;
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
                if (this.replicas < 12) this.replicas++;
              }}
            >
              <NcIcon name="plus" size="14px" />
            </NcButton>
          </div>

          <div class="nw-mini-scaler-stats">
            <NcBadge status="primary" variant="outline">{this.i18n.formatNumber(this.rps)} req/s</NcBadge>
            <NcBadge status="success" variant="outline">0 deps</NcBadge>
          </div>
        </div>

        <NcSlider
          value={this.replicas}
          min={1}
          max={12}
          step={1}
          showValue
          unit=" nodes"
          aria-label="Replica count"
          onInput={(v: number) => {
            this.replicas = v;
          }}
        />

        <NcProgressBar value={this.utilization} status={status} showValue />
      </div>
    );
  }
}

@Component()
export class SignalsMiniDemo extends Component {
  @Signal() mode: 'signals' | 'class' = 'signals';
  @Signal() count: number = 4;

  @Computed()
  get doubled(): number {
    return this.count * 2;
  }

  @Computed()
  get squared(): number {
    return this.count * this.count;
  }

  render() {
    return (
      <div class="nw-demo-box">
        <div class="nw-demo-box-header">
          <div class="nw-demo-box-title">
            <NcIcon name="zap" size="16px" status="primary" />
            <span>Fine-Grained Signals &amp; @Component Live</span>
          </div>
          <div class="nw-pill-toggle" role="group" aria-label="Reactivity syntax">
            <button
              type="button"
              class={this.mode === 'signals' ? 'nw-pill-btn nw-pill-btn--active' : 'nw-pill-btn'}
              aria-pressed={this.mode === 'signals' ? 'true' : 'false'}
              onClick={() => {
                this.mode = 'signals';
              }}
            >
              signal()
            </button>
            <button
              type="button"
              class={this.mode === 'class' ? 'nw-pill-btn nw-pill-btn--active' : 'nw-pill-btn'}
              aria-pressed={this.mode === 'class' ? 'true' : 'false'}
              onClick={() => {
                this.mode = 'class';
              }}
            >
              @Component
            </button>
          </div>
        </div>

        {this.mode === 'class' ? (
          <ReactiveScalerCard />
        ) : (
          <div class="nw-mini-scaler">
            <div class="nw-mini-scaler-row">
              <div class="nw-mini-scaler-controls">
                <NcButton
                  variant="outline"
                  status="secondary"
                  size="sm"
                  onClick={() => {
                    this.count = Math.max(0, this.count - 1);
                  }}
                >
                  -1
                </NcButton>
                <span class="nw-mini-scaler-num">{this.count}</span>
                <NcButton
                  variant="filled"
                  status="primary"
                  size="sm"
                  onClick={() => {
                    this.count += 1;
                  }}
                >
                  +1
                </NcButton>
                <NcButton
                  variant="ghost"
                  status="secondary"
                  size="sm"
                  onClick={() => {
                    this.count = 4;
                  }}
                >
                  Reset
                </NcButton>
              </div>
              <div class="nw-mini-scaler-stats">
                <NcBadge status="info" variant="outline">x2 = {this.doubled}</NcBadge>
                <NcBadge status="primary" variant="outline">x² = {this.squared}</NcBadge>
              </div>
            </div>
            <NcProgressBar value={Math.min(100, this.count * 10)} status="primary" showValue />
          </div>
        )}
      </div>
    );
  }
}

// ---------------------------------------------------------------------------
// 2. Core Primitives Mini-Demo (<Show>, <For>, <ErrorBoundary>, createId)
// ---------------------------------------------------------------------------

function ExplodingProbe({ explode }: { explode: boolean }) {
  if (explode) {
    throw new Error('Simulated widget failure caught cleanly by <ErrorBoundary>.');
  }
  return (
    <NcAlert status="success" title="Protected Subtree Healthy">
      No errors thrown. Trigger the fault button to see ErrorBoundary recovery in action.
    </NcAlert>
  );
}

@Component()
export class PrimitivesMiniDemo extends Component {
  private readonly fieldId = createId();
  @Signal() showList: boolean = true;
  @Signal() triggerCrash: boolean = false;
  @Signal() items: Array<{ id: string; label: string }> = [
    { id: 'sig', label: 'signal() / computed()' },
    { id: 'show', label: '<Show> & <For>' },
    { id: 'eb', label: '<ErrorBoundary> + createId()' },
  ];

  render() {
    return (
      <div class="nw-demo-box">
        <div class="nw-demo-box-header">
          <div class="nw-demo-box-title">
            <NcIcon name="shield" size="16px" status="primary" />
            <span>&lt;Show&gt;, &lt;For&gt;, &lt;ErrorBoundary&gt; &amp; createId()</span>
          </div>
          <NcBadge status="info" variant="outline" size="sm">createId: {this.fieldId}</NcBadge>
        </div>

        <div class="nw-row">
          <NcButton
            size="sm"
            variant="outline"
            status="secondary"
            onClick={() => {
              this.showList = !this.showList;
            }}
          >
            {this.showList ? 'Hide <Show> List' : 'Reveal <Show> List'}
          </NcButton>
          <NcButton
            size="sm"
            variant="outline"
            status="primary"
            onClick={() => {
              const nextNum = this.items.length + 1;
              this.items = [...this.items, { id: `item-${nextNum}`, label: `Dynamic Node #${nextNum}` }];
            }}
          >
            Append &lt;For&gt; Item
          </NcButton>
          <NcButton
            size="sm"
            variant="outline"
            status="danger"
            onClick={() => {
              this.triggerCrash = true;
            }}
          >
            Trigger Render Fault
          </NcButton>
        </div>

        <Show
          when={this.showList}
          fallback={<p class="nw-muted">List hidden via &lt;Show fallback=&#123;...&#125;&gt;.</p>}
        >
          <div class="nw-chip-list">
            <For each={this.items} keyFn={(item) => item.id}>
              {(item) => (
                <NcBadge status="primary" variant="outline">
                  {item.label}
                </NcBadge>
              )}
            </For>
          </div>
        </Show>

        <ErrorBoundary
          resetKeys={[this.triggerCrash]}
          fallback={(err, reset) => (
            <NcAlert
              status="danger"
              title="ErrorBoundary Fallback Rendered"
              action="Recover"
              onAction={() => {
                this.triggerCrash = false;
                reset();
              }}
            >
              {err instanceof Error ? err.message : String(err)}
            </NcAlert>
          )}
        >
          <ExplodingProbe explode={this.triggerCrash} />
        </ErrorBoundary>
      </div>
    );
  }
}

// ---------------------------------------------------------------------------
// 3. Schema & DTO Validation Mini-Demo
// ---------------------------------------------------------------------------

const RELEASE_CHANNELS = ['staging', 'canary', 'production'] as const;

class QuickReleaseDto {
  @Trim()
  @IsString()
  @MinLength(3)
  service!: string;

  @Trim()
  @IsEmail()
  ownerEmail!: string;

  @IsEnum(RELEASE_CHANNELS)
  channel: 'staging' | 'canary' | 'production' = 'staging';

  @ToNumber()
  @IsInt()
  @Min(1)
  @Max(64)
  replicas: number = 3;
}

function readEvVal(ev: unknown): string {
  if (typeof ev === 'string') return ev;
  return (ev as { target?: { value?: string } } | null)?.target?.value ?? '';
}

@Component()
export class SchemaMiniDemo extends Component {
  @Signal() service: string = 'checkout-api';
  @Signal() email: string = 'ops@nulweld.dev';
  @Signal() channel: string = 'canary';
  @Signal() replicas: string = '4';
  @Signal() errors: Array<{ property: string; message: string }> = [];
  @Signal() validated: string | null = null;

  private runCheck = async () => {
    const dto = plainToInstance(QuickReleaseDto, {
      service: this.service,
      ownerEmail: this.email,
      channel: this.channel,
      replicas: this.replicas,
    });
    const issues = await validate(dto);
    if (issues.length > 0) {
      this.errors = issues.map((issue) => ({
        property: issue.property,
        message: Object.values(issue.constraints || {})[0] || 'Invalid value',
      }));
      this.validated = null;
    } else {
      this.errors = [];
      this.validated = JSON.stringify(dto);
    }
  };

  render() {
    return (
      <div class="nw-demo-box">
        <div class="nw-demo-box-header">
          <div class="nw-demo-box-title">
            <NcIcon name="shield" size="16px" status="success" />
            <span>Live @nulweld/schema DTO Validator</span>
          </div>
          <NcButton size="sm" status="primary" onClick={this.runCheck}>
            Validate DTO
          </NcButton>
        </div>

        <div class="nw-form-grid-2">
          <NcField label="Service (@MinLength(3))">
            <NcInput
              size="sm"
              value={this.service}
              onInput={(ev: Event) => {
                this.service = readEvVal(ev);
              }}
            />
          </NcField>
          <NcField label="Owner (@IsEmail)">
            <NcInput
              size="sm"
              value={this.email}
              onInput={(ev: Event) => {
                this.email = readEvVal(ev);
              }}
            />
          </NcField>
          <NcField label="Channel (@IsEnum)">
            <NcSelect
              size="sm"
              value={this.channel}
              options={RELEASE_CHANNELS.map((c) => ({ value: c, label: c }))}
              onChange={(val: string) => {
                this.channel = val;
              }}
            />
          </NcField>
          <NcField label="Replicas (@ToNumber @Min(1) @Max(64))">
            <NcInput
              size="sm"
              value={this.replicas}
              onInput={(ev: Event) => {
                this.replicas = readEvVal(ev);
              }}
            />
          </NcField>
        </div>

        {this.errors.length > 0 ? (
          <NcAlert status="danger" title={`${this.errors.length} validation error(s)`}>
            {this.errors.map((e) => `${e.property}: ${e.message}`).join(' · ')}
          </NcAlert>
        ) : null}

        {this.validated ? (
          <NcAlert status="success" title="DTO Validated & Coerced">
            <span class="nw-mono">{this.validated}</span>
          </NcAlert>
        ) : null}
      </div>
    );
  }
}

// ---------------------------------------------------------------------------
// 4. i18n Intl Mini-Demo
// ---------------------------------------------------------------------------

export function I18nMiniDemo() {
  const { locale, setLocale, formatCurrency, formatNumber, formatDate } = inject(I18N_TOKEN);
  const sampleDate = new Date('2026-06-15T10:30:00Z');

  return (
    <div class="nw-demo-box">
      <div class="nw-demo-box-header">
        <div class="nw-demo-box-title">
          <NcIcon name="globe" size="16px" status="info" />
          <span>Native Intl Reactivity ({locale.value.toUpperCase()})</span>
        </div>
        <div class="nw-row">
          {(['en', 'de'] as const).map((code) => (
            <NcButton
              key={code}
              size="sm"
              variant={locale.value === code ? 'filled' : 'outline'}
              status={locale.value === code ? 'primary' : 'secondary'}
              onClick={() => setLocale(code)}
            >
              {code.toUpperCase()}
            </NcButton>
          ))}
        </div>
      </div>

      <div class="nw-stat-row-3">
        <div class="nw-stat-tile">
          <span class="nw-stat-tile-label">formatCurrency</span>
          <strong class="nw-stat-tile-val">{formatCurrency(12450.75, 'EUR')}</strong>
        </div>
        <div class="nw-stat-tile">
          <span class="nw-stat-tile-label">formatNumber</span>
          <strong class="nw-stat-tile-val">{formatNumber(9876543.21)}</strong>
        </div>
        <div class="nw-stat-tile">
          <span class="nw-stat-tile-label">formatDate</span>
          <strong class="nw-stat-tile-val">{formatDate(sampleDate, { dateStyle: 'medium', timeZone: 'UTC' })}</strong>
        </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// 5. Overlays (Toast + Dialog) Mini-Demo
// ---------------------------------------------------------------------------

@Component()
export class OverlaysMiniDemo extends Component {
  private readonly toast = inject(TOAST_TOKEN, { optional: true });
  private readonly dialog = inject(DIALOG_TOKEN, { optional: true });
  @Signal() lastDecision: string = 'No confirmation triggered yet.';

  render() {
    return (
      <div class="nw-demo-box">
        <div class="nw-demo-box-header">
          <div class="nw-demo-box-title">
            <NcIcon name="bell" size="16px" status="primary" />
            <span>Native &lt;dialog&gt; &amp; Reactive Toast Service</span>
          </div>
          <NcBadge status="success" variant="outline" size="sm">Zero CDK</NcBadge>
        </div>

        <div class="nw-row">
          <NcButton
            size="sm"
            status="primary"
            onClick={() => {
              this.toast?.show({
                title: 'Nulweld UI Toast',
                message: 'Dispatched reactively via inject(TOAST_TOKEN) with zero external code.',
                status: 'info',
                durationMs: 3200,
              });
            }}
          >
            Trigger Toast
          </NcButton>
          <NcButton
            size="sm"
            variant="outline"
            status="secondary"
            onClick={async () => {
              if (!this.dialog) return;
              const ok = await this.dialog.confirm({
                title: 'Publish Zero-Dep Release?',
                message: 'This confirmation runs on the browser native <dialog> top layer.',
                confirmText: 'Confirm',
                cancelText: 'Cancel',
                status: 'primary',
              });
              this.lastDecision = ok ? 'Confirmed via native <dialog>!' : 'Cancelled by user.';
              if (ok) {
                this.toast?.show({
                  title: 'Confirmed',
                  message: 'Native <dialog> returned true.',
                  status: 'success',
                  durationMs: 2500,
                });
              }
            }}
          >
            Open Confirm Dialog
          </NcButton>
          <span class="nw-muted">{this.lastDecision}</span>
        </div>
      </div>
    );
  }
}

// ---------------------------------------------------------------------------
// 6. Frontend DI & createContext() / getContext() Mini-Demo
// ---------------------------------------------------------------------------

const DemoDensityCtx = createContext<'comfortable' | 'compact'>('comfortable');

function DensityConsumerBadge({ label }: { label: string }) {
  const density = getContext(DemoDensityCtx);
  return (
    <NcBadge status={density === 'compact' ? 'warning' : 'primary'} variant="outline" size={density === 'compact' ? 'sm' : 'md'}>
      {label}: {density}
    </NcBadge>
  );
}

@Component()
export class FrontendDiMiniDemo extends Component {
  @Signal() density: 'comfortable' | 'compact' = 'comfortable';

  render() {
    return (
      <div class="nw-demo-box">
        <div class="nw-demo-box-header">
          <div class="nw-demo-box-title">
            <NcIcon name="layers" size="16px" status="primary" />
            <span>Scoped createContext() / getContext() Live</span>
          </div>
          <div class="nw-pill-toggle" role="group" aria-label="Context density">
            <button
              type="button"
              class={this.density === 'comfortable' ? 'nw-pill-btn nw-pill-btn--active' : 'nw-pill-btn'}
              aria-pressed={this.density === 'comfortable' ? 'true' : 'false'}
              onClick={() => { this.density = 'comfortable'; }}
            >
              comfortable
            </button>
            <button
              type="button"
              class={this.density === 'compact' ? 'nw-pill-btn nw-pill-btn--active' : 'nw-pill-btn'}
              aria-pressed={this.density === 'compact' ? 'true' : 'false'}
              onClick={() => { this.density = 'compact'; }}
            >
              compact
            </button>
          </div>
        </div>

        <div class="nw-row">
          <DensityConsumerBadge label="Default root" />
          <DemoDensityCtx.Provider value={this.density}>
            <DensityConsumerBadge label="Scoped subtree" />
          </DemoDensityCtx.Provider>
        </div>
      </div>
    );
  }
}

// ---------------------------------------------------------------------------
// 7. Interactive 7-Stage Server Request Pipeline & Custom Guards Simulator
// ---------------------------------------------------------------------------

const ChargeSchema = s.object({
  amountCents: s.coerce.number().int().min(100).max(500_000),
  currency: s.enum(['EUR', 'USD', 'GBP'] as const),
});

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

interface PipelineStageTrace {
  readonly id: string;
  readonly stage: string;
  readonly status: 'pass' | 'skip' | 'block' | 'filter';
  readonly detail: string;
}

interface PipelineSimResult {
  readonly httpStatus: number;
  readonly statusText: string;
  readonly headers: Record<string, string>;
  readonly body: Record<string, unknown>;
  readonly stages: readonly PipelineStageTrace[];
}

type RoutePresetId = 'charge' | 'status' | 'order-by-id' | 'method-405';
type PersonaId = 'anonymous' | 'viewer' | 'editor' | 'admin';

const PERSONAS: Record<PersonaId, { label: string; sub?: string; role?: string; permissions: readonly string[] }> = {
  anonymous: { label: 'Anonymous (no Bearer JWT)', permissions: [] },
  viewer: { label: 'Viewer (read-only)', sub: 'usr_viewer', role: 'VIEWER', permissions: ['orders.read'] },
  editor: { label: 'Editor (billing.write)', sub: 'usr_editor', role: 'EDITOR', permissions: ['orders.read', 'billing.write'] },
  admin: { label: 'Admin (all permissions)', sub: 'usr_admin', role: 'ADMIN', permissions: ['orders.read', 'billing.write', 'admin.*'] },
};

function runPipelineSimulation(input: {
  preset: RoutePresetId;
  persona: PersonaId;
  tenantId: string;
  featureEnabled: boolean;
  envelopeEnabled: boolean;
  amountCents: string;
  currency: string;
  orderId: string;
}): PipelineSimResult {
  const reqId = 'req_9f42c1a8';
  const stages: PipelineStageTrace[] = [];
  const baseHeaders: Record<string, string> = {
    'X-Request-Id': reqId,
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
  };

  const routeMeta =
    input.preset === 'charge'
      ? { method: 'POST', path: '/api/billing/charge', isPublic: false, requiresTenant: true, permission: 'billing.write', feature: 'instant_billing' }
      : input.preset === 'status'
        ? { method: 'GET', path: '/api/billing/status', isPublic: true, requiresTenant: false, permission: null, feature: null }
        : input.preset === 'order-by-id'
          ? { method: 'GET', path: `/api/orders/${input.orderId || 'not-a-uuid'}`, isPublic: false, requiresTenant: true, permission: 'orders.read', feature: null }
          : { method: 'DELETE', path: '/api/billing/charge', isPublic: false, requiresTenant: false, permission: null, feature: null };

  const failWithProblem = (
    status: number,
    statusText: string,
    typeSlug: string,
    detail: string,
    extraHeaders: Record<string, string> = {},
    issues?: Array<{ path: (string | number)[]; code: string; message: string }>,
  ): PipelineSimResult => {
    stages.push({
      id: 'filter',
      stage: 'Exception Filter (RFC 9457)',
      status: 'filter',
      detail: `DefaultExceptionFilter serialized HTTP ${status} application/problem+json`,
    });
    return {
      httpStatus: status,
      statusText,
      headers: {
        ...baseHeaders,
        'Content-Type': 'application/problem+json',
        'X-Response-Time': '1.4ms',
        ...extraHeaders,
      },
      body: {
        type: `https://nulweld.dev/errors/${typeSlug}`,
        title: statusText,
        status,
        detail,
        instance: routeMeta.path,
        requestId: reqId,
        ...(issues ? { issues } : {}),
      },
      stages,
    };
  };

  // Stage 1: RequestContext (ALS)
  stages.push({
    id: 'als',
    stage: '1. RequestContext (ALS)',
    status: 'pass',
    detail: `Initialized AsyncLocalStorage store with requestId=${reqId}`,
  });

  // Stage 2: Middleware
  stages.push({
    id: 'mw',
    stage: '2. Middleware',
    status: 'pass',
    detail: 'securityHeaders() + timingMiddleware matched /api/* (set X-Request-Id & X-Response-Time)',
  });

  // Stage 3: Radix + URLPattern Router
  if (input.preset === 'method-405') {
    stages.push({
      id: 'router',
      stage: '3. Radix + URLPattern Router',
      status: 'block',
      detail: 'Path /api/billing/charge exists for POST only -> threw 405 MethodNotAllowedException',
    });
    return failWithProblem(
      405,
      'Method Not Allowed',
      'method-not-allowed',
      'Method DELETE is not allowed on /api/billing/charge',
      { Allow: 'POST' },
    );
  }
  stages.push({
    id: 'router',
    stage: '3. Radix + URLPattern Router',
    status: 'pass',
    detail: `Matched ${routeMeta.method} ${routeMeta.path}`,
  });

  // Stage 4: Guards (AuthGuard -> Custom TenantHeaderGuard -> RBAC -> Custom FeatureFlagGuard)
  const caller = PERSONAS[input.persona];
  if (routeMeta.isPublic) {
    stages.push({
      id: 'guards',
      stage: '4. Guards (CanActivate)',
      status: 'skip',
      detail: '@Public() metadata detected — AuthGuard and RBAC bypassed cleanly',
    });
  } else {
    if (!caller.sub) {
      stages.push({
        id: 'guards',
        stage: '4. Guards (AuthGuard)',
        status: 'block',
        detail: 'Missing Authorization: Bearer <jwt> -> threw 401 UnauthorizedException',
      });
      return failWithProblem(401, 'Unauthorized', 'unauthorized', 'Missing or invalid Bearer token');
    }
    const cleanTenant = input.tenantId.trim();
    if (routeMeta.requiresTenant && !cleanTenant) {
      stages.push({
        id: 'guards',
        stage: '4. Guards (Custom TenantHeaderGuard)',
        status: 'block',
        detail: 'Custom guard rejected missing X-Tenant-Id header -> threw 403 ForbiddenException',
      });
      return failWithProblem(403, 'Forbidden', 'forbidden', 'Missing required X-Tenant-Id header');
    }
    if (routeMeta.permission && !caller.permissions.includes(routeMeta.permission) && caller.role !== 'ADMIN') {
      stages.push({
        id: 'guards',
        stage: '4. Guards (@RequirePermissions)',
        status: 'block',
        detail: `User "${caller.sub}" lacks permission "${routeMeta.permission}" -> threw 403 ForbiddenException`,
      });
      return failWithProblem(
        403,
        'Forbidden',
        'forbidden',
        `Missing required permission: ${routeMeta.permission}`,
      );
    }
    if (routeMeta.feature && !input.featureEnabled) {
      stages.push({
        id: 'guards',
        stage: '4. Guards (Custom FeatureFlagGuard)',
        status: 'block',
        detail: `@SetMetadata("featureFlag", "${routeMeta.feature}") disabled in ConfigService -> 403 ForbiddenException`,
      });
      return failWithProblem(
        403,
        'Forbidden',
        'forbidden',
        `Feature "${routeMeta.feature}" is disabled for this environment`,
      );
    }
    stages.push({
      id: 'guards',
      stage: '4. Guards (Auth + Custom + RBAC)',
      status: 'pass',
      detail: `AuthGuard (${caller.sub}) -> TenantHeaderGuard (${cleanTenant}) -> RBAC (${routeMeta.permission ?? 'ok'})${routeMeta.feature ? ' -> FeatureFlagGuard (enabled)' : ''}`,
    });
  }

  // Stage 5: Interceptors (before)
  stages.push({
    id: 'interceptor-pre',
    stage: '5. Interceptors (before)',
    status: input.envelopeEnabled ? 'pass' : 'skip',
    detail: input.envelopeEnabled
      ? 'EnvelopeInterceptor entered async onion wrapper (timer started)'
      : 'EnvelopeInterceptor disabled — returning raw handler payload',
  });

  // Stage 6: Pipes & @nulweld/schema Validation
  let validatedData: Record<string, unknown> = {};
  if (input.preset === 'charge') {
    const parsed = ChargeSchema.safeParse({
      amountCents: input.amountCents,
      currency: input.currency,
    });
    if (!parsed.ok) {
      stages.push({
        id: 'pipes',
        stage: '6. Pipes (ValidationPipe)',
        status: 'block',
        detail: `@nulweld/schema ValidationPipe failed with ${parsed.issues.length} issue(s) -> 400 BadRequestException`,
      });
      return failWithProblem(
        400,
        'Bad Request',
        'bad-request',
        'Validation failed for body',
        {},
        parsed.issues.map((i) => ({ path: [...i.path], code: i.code, message: i.message })),
      );
    }
    validatedData = parsed.data;
    stages.push({
      id: 'pipes',
      stage: '6. Pipes (ValidationPipe)',
      status: 'pass',
      detail: `Coerced & validated ChargeDto (${parsed.data.amountCents} ${parsed.data.currency})`,
    });
  } else if (input.preset === 'order-by-id') {
    if (!UUID_RE.test(input.orderId.trim())) {
      stages.push({
        id: 'pipes',
        stage: '6. Pipes (UuidPipe)',
        status: 'block',
        detail: `UuidPipe rejected param ":id" ("${input.orderId}") -> 400 BadRequestException`,
      });
      return failWithProblem(
        400,
        'Bad Request',
        'bad-request',
        `Invalid UUID parameter: "${input.orderId}"`,
      );
    }
    validatedData = { id: input.orderId.trim() };
    stages.push({
      id: 'pipes',
      stage: '6. Pipes (UuidPipe)',
      status: 'pass',
      detail: `UuidPipe verified param :id=${input.orderId.trim()}`,
    });
  } else {
    stages.push({
      id: 'pipes',
      stage: '6. Pipes & Validation',
      status: 'skip',
      detail: 'No body/param pipes declared on GET /api/billing/status',
    });
  }

  // Stage 7: Handler + Interceptors (after)
  const rawPayload =
    input.preset === 'charge'
      ? {
          charged: true,
          tenantId: input.tenantId.trim(),
          actor: caller.sub,
          ...validatedData,
        }
      : input.preset === 'order-by-id'
        ? {
            id: validatedData.id,
            tenantId: input.tenantId.trim(),
            status: 'confirmed',
          }
        : { ok: true, service: 'billing', zeroDeps: true };

  stages.push({
    id: 'handler',
    stage: '7. Handler -> Interceptors (after)',
    status: 'pass',
    detail: input.envelopeEnabled
      ? 'Handler resolved; EnvelopeInterceptor wrapped payload in { data, meta }'
      : 'Handler resolved directly to JSON Web Response',
  });

  const httpStatus = input.preset === 'charge' ? 201 : 200;
  return {
    httpStatus,
    statusText: httpStatus === 201 ? 'Created' : 'OK',
    headers: {
      ...baseHeaders,
      'Content-Type': 'application/json',
      'X-Response-Time': '2.1ms',
    },
    body: input.envelopeEnabled
      ? { data: rawPayload, meta: { requestId: reqId, durationMs: 2.1 } }
      : rawPayload,
    stages,
  };
}

@Component()
export class PipelineSimulatorLab extends Component<{ compact?: boolean }> {
  @Signal() preset: RoutePresetId = 'charge';
  @Signal() persona: PersonaId = 'editor';
  @Signal() tenantId: string = 'tenant_acme';
  @Signal() featureEnabled: boolean = true;
  @Signal() envelopeEnabled: boolean = true;
  @Signal() amountCents: string = '4900';
  @Signal() currency: string = 'EUR';
  @Signal() orderId: string = '550e8400-e29b-41d4-a716-446655440000';

  render() {
    const sim = runPipelineSimulation({
      preset: this.preset,
      persona: this.persona,
      tenantId: this.tenantId,
      featureEnabled: this.featureEnabled,
      envelopeEnabled: this.envelopeEnabled,
      amountCents: this.amountCents,
      currency: this.currency,
      orderId: this.orderId,
    });

    const statusBadge =
      sim.httpStatus < 300 ? 'success' : sim.httpStatus === 400 ? 'warning' : 'danger';

    return (
      <div class="nw-lab-grid-2">
        <NcCard
          title="Simulated Request & Guard Context"
          subtitle="Toggle headers, RBAC persona, custom guards, pipes, and interceptors."
          bordered
        >
          <div class="nw-stack">
            <NcField label="Target Endpoint">
              <NcSelect
                size="sm"
                value={this.preset}
                options={[
                  { value: 'charge', label: 'POST /api/billing/charge (Auth + Tenant + RBAC + Feature + DTO)' },
                  { value: 'status', label: 'GET /api/billing/status (@Public())' },
                  { value: 'order-by-id', label: 'GET /api/orders/:id (Auth + Tenant + UuidPipe)' },
                  { value: 'method-405', label: 'DELETE /api/billing/charge (405 Method Not Allowed)' },
                ]}
                onChange={(v: string) => { this.preset = v as RoutePresetId; }}
              />
            </NcField>

            <NcField label="Caller Identity (AuthGuard + RBAC)">
              <NcSelect
                size="sm"
                value={this.persona}
                options={[
                  { value: 'anonymous', label: PERSONAS.anonymous.label },
                  { value: 'viewer', label: PERSONAS.viewer.label },
                  { value: 'editor', label: PERSONAS.editor.label },
                  { value: 'admin', label: PERSONAS.admin.label },
                ]}
                onChange={(v: string) => { this.persona = v as PersonaId; }}
              />
            </NcField>

            <NcField label="X-Tenant-Id Header (Custom TenantHeaderGuard)" hint="Clear to trigger 403 ForbiddenException">
              <NcInput
                size="sm"
                value={this.tenantId}
                placeholder="Empty -> blocked by TenantHeaderGuard"
                onInput={(ev: Event) => { this.tenantId = readEvVal(ev); }}
              />
            </NcField>

            {this.preset === 'charge' ? (
              <div class="nw-form-grid-2">
                <NcField label="amountCents (@nulweld/schema min 100)">
                  <NcInput
                    size="sm"
                    value={this.amountCents}
                    onInput={(ev: Event) => { this.amountCents = readEvVal(ev); }}
                  />
                </NcField>
                <NcField label="currency (EUR | USD | GBP)">
                  <NcSelect
                    size="sm"
                    value={this.currency}
                    options={[
                      { value: 'EUR', label: 'EUR' },
                      { value: 'USD', label: 'USD' },
                      { value: 'GBP', label: 'GBP' },
                      { value: 'INVALID', label: 'INVALID (trigger 400)' },
                    ]}
                    onChange={(v: string) => { this.currency = v; }}
                  />
                </NcField>
              </div>
            ) : null}

            {this.preset === 'order-by-id' ? (
              <NcField label=":id Route Param (UuidPipe)" hint="Edit to a non-UUID value to trigger 400 BadRequestException">
                <NcInput
                  size="sm"
                  value={this.orderId}
                  onInput={(ev: Event) => { this.orderId = readEvVal(ev); }}
                />
              </NcField>
            ) : null}

            <NcDivider spacing="sm" />

            <NcToggle
              checked={this.featureEnabled}
              label='FeatureFlagGuard: FEATURE_INSTANT_BILLING="true"'
              onChange={(v: boolean) => { this.featureEnabled = v; }}
            />
            <NcToggle
              checked={this.envelopeEnabled}
              label="EnvelopeInterceptor (wrap payload in { data, meta })"
              onChange={(v: boolean) => { this.envelopeEnabled = v; }}
            />
          </div>
        </NcCard>

        <div class="nw-stack">
          <NcCard
            title="7-Stage Execution Trace"
            subtitle="Deterministic pipeline matching @nulweld/server RequestPipeline."
            headerActions={
              <NcBadge status={statusBadge} size="sm">
                HTTP {sim.httpStatus} {sim.statusText}
              </NcBadge>
            }
            bordered
          >
            <div class="nw-pipeline-trace">
              {sim.stages.map((st) => {
                const badgeStatus =
                  st.status === 'pass'
                    ? 'success'
                    : st.status === 'skip'
                      ? 'default'
                      : st.status === 'filter'
                        ? 'warning'
                        : 'danger';
                const badgeText =
                  st.status === 'pass'
                    ? 'PASS'
                    : st.status === 'skip'
                      ? 'SKIP'
                      : st.status === 'filter'
                        ? 'FILTER'
                        : 'BLOCK';
                return (
                  <div key={st.id} class={`nw-pipeline-row nw-pipeline-row--${st.status}`}>
                    <div class="nw-row-between">
                      <strong class="nw-pipeline-stage">{st.stage}</strong>
                      <NcBadge status={badgeStatus} variant="outline" size="sm">{badgeText}</NcBadge>
                    </div>
                    <span class="nw-pipeline-detail">{st.detail}</span>
                  </div>
                );
              })}
            </div>
          </NcCard>

          <CodeBlock
            compact
            title={`HTTP ${sim.httpStatus} · ${sim.headers['Content-Type']}`}
            language="json"
            code={JSON.stringify({ headers: sim.headers, body: sim.body }, null, 2)}
          />
        </div>
      </div>
    );
  }
}

// ---------------------------------------------------------------------------
// 8. Interactive Workspace & Shared Library Boundary Simulator
// ---------------------------------------------------------------------------

type WorkspaceSourceId = 'erp-web' | 'erp-api' | 'erp-shared' | 'billing-node';
type WorkspaceImportId =
  | 'erp-shared-alias'
  | 'erp-shared-relative'
  | 'billing-node-alias'
  | 'node-crypto'
  | 'ssr-entry'
  | 'app-to-app';

interface WorkspaceProjectSpec {
  readonly id: WorkspaceSourceId;
  readonly label: string;
  readonly file: string;
  readonly projectType: 'application' | 'library';
  readonly runtime: 'browser' | 'node' | 'isomorphic';
  readonly scope: 'erp' | 'billing';
  readonly tags: readonly string[];
  readonly ssrEntry?: string;
}

const WORKSPACE_SOURCES: Record<WorkspaceSourceId, WorkspaceProjectSpec> = {
  'erp-web': {
    id: 'erp-web',
    label: 'apps/erp-web (Browser App · scope:erp)',
    file: 'apps/erp-web/app.tsx',
    projectType: 'application',
    runtime: 'browser',
    scope: 'erp',
    tags: ['type:app', 'runtime:browser', 'scope:erp'],
  },
  'erp-api': {
    id: 'erp-api',
    label: 'apps/erp-api (Node 24 Backend · scope:erp · ssr: erp-web)',
    file: 'apps/erp-api/orders.module.ts',
    projectType: 'application',
    runtime: 'node',
    scope: 'erp',
    tags: ['type:app', 'runtime:node', 'scope:erp'],
    ssrEntry: 'apps/erp-web/app.tsx',
  },
  'erp-shared': {
    id: 'erp-shared',
    label: 'libs/erp-shared (Isomorphic Lib · @workspace/erp-shared)',
    file: 'libs/erp-shared/index.ts',
    projectType: 'library',
    runtime: 'isomorphic',
    scope: 'erp',
    tags: ['type:lib', 'runtime:isomorphic', 'scope:erp'],
  },
  'billing-node': {
    id: 'billing-node',
    label: 'libs/billing-node (Node Lib · @workspace/billing-node · scope:billing)',
    file: 'libs/billing-node/index.ts',
    projectType: 'library',
    runtime: 'node',
    scope: 'billing',
    tags: ['type:lib', 'runtime:node', 'scope:billing'],
  },
};

const WORKSPACE_IMPORTS: Record<WorkspaceImportId, { specifier: string; label: string }> = {
  'erp-shared-alias': {
    specifier: '@workspace/erp-shared',
    label: "import { CreateOrderDto } from '@workspace/erp-shared'",
  },
  'erp-shared-relative': {
    specifier: '../../libs/erp-shared/index.ts',
    label: "import { CreateOrderDto } from '../../libs/erp-shared/index.ts'",
  },
  'billing-node-alias': {
    specifier: '@workspace/billing-node',
    label: "import { signWebhook } from '@workspace/billing-node'",
  },
  'node-crypto': {
    specifier: 'node:crypto',
    label: "import crypto from 'node:crypto'",
  },
  'ssr-entry': {
    specifier: '../erp-web/app.tsx',
    label: "import { App } from '../erp-web/app.tsx'",
  },
  'app-to-app': {
    specifier: '../erp-api/orders.module.ts',
    label: "import { OrdersService } from '../erp-api/orders.module.ts'",
  },
};

interface BoundaryEvaluation {
  readonly ok: boolean;
  readonly rule: string;
  readonly code: string;
  readonly message: string;
  readonly resolution: string;
  readonly fix?: string;
}

function evaluateWorkspaceBoundary(sourceId: WorkspaceSourceId, importId: WorkspaceImportId): BoundaryEvaluation {
  const src = WORKSPACE_SOURCES[sourceId];
  const imp = WORKSPACE_IMPORTS[importId];

  if (importId === 'node-crypto') {
    if (src.runtime === 'node') {
      return {
        ok: true,
        rule: 'nulweld audit (runtime boundary)',
        code: 'PASS',
        message: `${src.id} declares runtime: "node", so Node 24 built-ins (node:crypto) are permitted.`,
        resolution: 'Allowed by nulweld audit — Node 24 native built-in module (zero external dependencies).',
      };
    }
    return {
      ok: false,
      rule: 'nulweld audit (runtime boundary)',
      code: 'unmapped_import',
      message: `${src.file} (${src.runtime}) cannot import Node built-in "${imp.specifier}".`,
      resolution: 'Blocked by nulweld audit.',
      fix: 'Move Node crypto logic to a runtime: "node" app or library, or use Web Crypto (globalThis.crypto.subtle) for isomorphic code.',
    };
  }

  if (importId === 'erp-shared-alias') {
    if (sourceId === 'billing-node') {
      return {
        ok: false,
        rule: 'nulweld/enforce-module-boundaries',
        code: 'boundary_tag_constraint',
        message: 'Projects tagged "scope:billing" cannot depend on "scope:erp" (@workspace/erp-shared).',
        resolution: 'Blocked by nulweld.json boundaries.rules.',
        fix: 'Move cross-domain types to a "scope:shared" library or explicitly allow "scope:erp" in nulweld.json.',
      };
    }
    return {
      ok: true,
      rule: 'nulweld/enforce-module-boundaries',
      code: 'PASS',
      message: `${src.id} cleanly imports isomorphic library @workspace/erp-shared via its public importPath.`,
      resolution:
        src.runtime === 'browser'
          ? 'Browser dev: auto-merged Import Map -> /libs/erp-shared/index.ts · Build: hashed into dist/'
          : src.runtime === 'node'
            ? 'Node 24 dev/test: @nulweld/server/register -> libs/erp-shared/index.ts · Build: AOT-lowered into dist/server/'
            : 'Same isomorphic library boundary (browser + Node safe).',
    };
  }

  if (importId === 'erp-shared-relative') {
    if (sourceId === 'erp-shared') {
      return {
        ok: true,
        rule: 'nulweld/enforce-module-boundaries',
        code: 'PASS',
        message: 'Intra-library relative imports stay inside libs/erp-shared.',
        resolution: 'Local relative ESM module inside libs/erp-shared.',
      };
    }
    return {
      ok: false,
      rule: 'nulweld/enforce-module-boundaries',
      code: 'boundary_deep_relative_import',
      message: `Project "${src.id}" must import library "erp-shared" via "@workspace/erp-shared" instead of relative path "${imp.specifier}".`,
      resolution: 'Blocked by nulweld lint & audit.',
      fix: "Replace with `import { CreateOrderDto } from '@workspace/erp-shared'`.",
    };
  }

  if (importId === 'billing-node-alias') {
    if (sourceId === 'billing-node') {
      return {
        ok: true,
        rule: 'nulweld/enforce-module-boundaries',
        code: 'PASS',
        message: 'Self-reference inside libs/billing-node (runtime: "node").',
        resolution: 'Node 24 only (never exposed over /libs/*).',
      };
    }
    if (src.runtime === 'browser') {
      return {
        ok: false,
        rule: 'nulweld/enforce-module-boundaries',
        code: 'boundary_runtime_mismatch',
        message: 'Browser project "erp-web" cannot import Node-only library "billing-node" (@workspace/billing-node).',
        resolution: 'Blocked in audit AND omitted from browser Import Map + blocked on HTTP /libs/* by isBrowserAccessibleLibFile().',
        fix: 'Expose an HTTP/RPC endpoint from apps/erp-api instead, or extract pure types into an isomorphic lib.',
      };
    }
    if (src.runtime === 'isomorphic') {
      return {
        ok: false,
        rule: 'nulweld/enforce-module-boundaries',
        code: 'boundary_runtime_mismatch',
        message: 'Isomorphic library "erp-shared" can only import isomorphic libraries, not node project "billing-node".',
        resolution: 'Blocked by nulweld lint & audit.',
        fix: 'Keep libs/erp-shared strictly isomorphic so both browser and Node apps can execute it.',
      };
    }
    return {
      ok: false,
      rule: 'nulweld/enforce-module-boundaries',
      code: 'boundary_tag_constraint',
      message: 'Projects tagged "scope:erp" (erp-api) can only depend on [scope:erp, scope:shared, scope:framework], not "scope:billing".',
      resolution: 'Blocked by nulweld.json tag rules.',
      fix: 'Tag libs/billing-node with "scope:shared" if multiple backend domains should reuse it.',
    };
  }

  if (importId === 'ssr-entry') {
    if (sourceId === 'erp-web') {
      return {
        ok: true,
        rule: 'nulweld/enforce-module-boundaries',
        code: 'PASS',
        message: 'Local module inside apps/erp-web.',
        resolution: 'Same browser application.',
      };
    }
    if (sourceId === 'erp-api') {
      return {
        ok: true,
        rule: 'nulweld/enforce-module-boundaries',
        code: 'PASS (SSR Bridge)',
        message: 'Allowed because apps/erp-api/project.json explicitly declares ssr: { project: "erp-web", entry: "apps/erp-web/app.tsx" } and shares scope:erp.',
        resolution: 'Node 24 SSR loader (@nulweld/server/register) compiles .tsx on the fly; nulweld build AOT-lowers it into dist/server/.',
      };
    }
    return {
      ok: false,
      rule: 'nulweld/enforce-module-boundaries',
      code: 'boundary_lib_to_app',
      message: `Library "${src.id}" cannot depend on application "erp-web" ("${imp.specifier}").`,
      resolution: 'Always forbidden by nulweld lint & audit.',
      fix: 'Invert the dependency: apps import from libs/, never the reverse.',
    };
  }

  // app-to-app: ../erp-api/orders.module.ts
  if (sourceId === 'erp-api') {
    return {
      ok: true,
      rule: 'nulweld/enforce-module-boundaries',
      code: 'PASS',
      message: 'Local backend module inside apps/erp-api.',
      resolution: 'Same Node 24 application.',
    };
  }
  if (src.projectType === 'library') {
    return {
      ok: false,
      rule: 'nulweld/enforce-module-boundaries',
      code: 'boundary_lib_to_app',
      message: `Library "${src.id}" cannot depend on application "erp-api" ("${imp.specifier}").`,
      resolution: 'Always forbidden by nulweld lint & audit.',
      fix: 'Move shared domain logic into libs/ and import it from both apps.',
    };
  }
  return {
    ok: false,
    rule: 'nulweld/enforce-module-boundaries',
    code: 'boundary_app_to_app',
    message: `Application "erp-web" cannot import from application "erp-api" ("${imp.specifier}").`,
    resolution: 'Blocked by nulweld lint & audit.',
    fix: 'Extract shared DTOs/contracts into libs/erp-shared and import from "@workspace/erp-shared".',
  };
}

@Component()
export class WorkspaceBoundaryMiniDemo extends Component {
  @Signal() sourceId: WorkspaceSourceId = 'erp-web';
  @Signal() importId: WorkspaceImportId = 'erp-shared-alias';

  render() {
    const src = WORKSPACE_SOURCES[this.sourceId];
    const imp = WORKSPACE_IMPORTS[this.importId];
    const verdict = evaluateWorkspaceBoundary(this.sourceId, this.importId);

    return (
      <div class="nw-demo-box">
        <div class="nw-demo-box-header">
          <div class="nw-demo-box-title">
            <NcIcon name="shield" size="16px" status={verdict.ok ? 'success' : 'danger'} />
            <span>Workspace &amp; Shared Library Boundary Checker (nulweld audit)</span>
          </div>
          <NcBadge status={verdict.ok ? 'success' : 'danger'} size="sm">
            {verdict.code}
          </NcBadge>
        </div>

        <div class="nw-form-grid-2">
          <NcField label="Source Workspace Project">
            <NcSelect
              size="sm"
              value={this.sourceId}
              options={Object.values(WORKSPACE_SOURCES).map((p) => ({
                value: p.id,
                label: p.label,
              }))}
              onChange={(v: string) => {
                this.sourceId = v as WorkspaceSourceId;
              }}
            />
          </NcField>

          <NcField label="Import Statement Under Audit">
            <NcSelect
              size="sm"
              value={this.importId}
              options={(Object.keys(WORKSPACE_IMPORTS) as WorkspaceImportId[]).map((id) => ({
                value: id,
                label: WORKSPACE_IMPORTS[id].specifier,
              }))}
              onChange={(v: string) => {
                this.importId = v as WorkspaceImportId;
              }}
            />
          </NcField>
        </div>

        <div class="nw-row">
          {src.tags.map((tag) => (
            <NcBadge key={tag} status="info" variant="outline" size="sm">
              {tag}
            </NcBadge>
          ))}
          {src.ssrEntry ? (
            <NcBadge status="primary" variant="outline" size="sm">
              ssr.entry: {src.ssrEntry}
            </NcBadge>
          ) : null}
        </div>

        <CodeBlock
          compact
          title={src.file}
          language="ts"
          code={imp.label}
        />

        <NcAlert
          status={verdict.ok ? 'success' : 'danger'}
          title={`${verdict.ok ? 'Boundary Passed' : 'Boundary Violation'} · ${verdict.rule}`}
        >
          <div class="nw-stack-sm">
            <div>{verdict.message}</div>
            <div class="nw-muted">
              <strong>Resolution:</strong> {verdict.resolution}
            </div>
            {verdict.fix ? (
              <div class="nw-muted">
                <strong>Recommended fix:</strong> {verdict.fix}
              </div>
            ) : null}
          </div>
        </NcAlert>
      </div>
    );
  }
}

export function DocEmbeddedDemo({ demoId }: { demoId: DocDemoId }) {
  switch (demoId) {
    case 'signals-counter':
      return <SignalsMiniDemo />;
    case 'core-primitives':
      return <PrimitivesMiniDemo />;
    case 'frontend-di':
      return <FrontendDiMiniDemo />;
    case 'schema-dto':
      return <SchemaMiniDemo />;
    case 'i18n-intl':
      return <I18nMiniDemo />;
    case 'ui-overlays':
      return <OverlaysMiniDemo />;
    case 'pipeline-simulator':
      return <PipelineSimulatorLab compact />;
    case 'workspace-boundaries':
      return <WorkspaceBoundaryMiniDemo />;
    default:
      return null;
  }
}
