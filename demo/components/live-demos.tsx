import {
  Component,
  Signal,
  Computed,
  ErrorBoundary,
  Show,
  For,
  useId,
  useSignal,
  useComputed,
} from '@nulweld/web';
import { useI18n } from '@nulweld/i18n';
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
} from '@nulweld/schema';
import {
  RcAlert,
  RcBadge,
  RcButton,
  RcField,
  RcIcon,
  RcInput,
  RcProgressBar,
  RcSelect,
  RcSlider,
  useDialog,
  useToast,
} from '@nulweld/ui';
import type { DocDemoId } from '../data/docs.ts';

// ---------------------------------------------------------------------------
// 1. Real Decorated @Component Class + Hooks Signals Mini-Demo
// ---------------------------------------------------------------------------

@Component()
export class ReactiveScalerCard extends Component<{ compact?: boolean }> {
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
            <RcButton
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
                if (this.replicas < 12) this.replicas++;
              }}
            >
              <RcIcon name="plus" size="14px" />
            </RcButton>
          </div>

          <div class="nw-mini-scaler-stats">
            <RcBadge status="primary" variant="outline">{this.rps.toLocaleString()} req/s</RcBadge>
            <RcBadge status="success" variant="outline">0 deps</RcBadge>
          </div>
        </div>

        <RcSlider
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

        <RcProgressBar value={this.utilization} status={status} showValue />
      </div>
    );
  }
}

export function SignalsMiniDemo() {
  const mode = useSignal<'hooks' | 'class'>('hooks');
  const count = useSignal(4);
  const doubled = useComputed(() => count.value * 2);
  const squared = useComputed(() => count.value * count.value);

  return (
    <div class="nw-demo-box">
      <div class="nw-demo-box-header">
        <div class="nw-demo-box-title">
          <RcIcon name="zap" size="16px" status="primary" />
          <span>Fine-Grained Signals &amp; @Component Live</span>
        </div>
        <div class="nw-pill-toggle" role="group" aria-label="Reactivity syntax">
          <button
            type="button"
            class={mode.value === 'hooks' ? 'nw-pill-btn nw-pill-btn--active' : 'nw-pill-btn'}
            aria-pressed={mode.value === 'hooks' ? 'true' : 'false'}
            onClick={() => {
              mode.value = 'hooks';
            }}
          >
            Hooks
          </button>
          <button
            type="button"
            class={mode.value === 'class' ? 'nw-pill-btn nw-pill-btn--active' : 'nw-pill-btn'}
            aria-pressed={mode.value === 'class' ? 'true' : 'false'}
            onClick={() => {
              mode.value = 'class';
            }}
          >
            @Component
          </button>
        </div>
      </div>

      {mode.value === 'class' ? (
        <ReactiveScalerCard />
      ) : (
        <div class="nw-mini-scaler">
          <div class="nw-mini-scaler-row">
            <div class="nw-mini-scaler-controls">
              <RcButton
                variant="outline"
                status="secondary"
                size="sm"
                onClick={() => {
                  count.value = Math.max(0, count.value - 1);
                }}
              >
                -1
              </RcButton>
              <span class="nw-mini-scaler-num">{count.value}</span>
              <RcButton
                variant="filled"
                status="primary"
                size="sm"
                onClick={() => {
                  count.value += 1;
                }}
              >
                +1
              </RcButton>
              <RcButton
                variant="ghost"
                status="secondary"
                size="sm"
                onClick={() => {
                  count.value = 4;
                }}
              >
                Reset
              </RcButton>
            </div>
            <div class="nw-mini-scaler-stats">
              <RcBadge status="info" variant="outline">x2 = {doubled.value}</RcBadge>
              <RcBadge status="primary" variant="outline">x² = {squared.value}</RcBadge>
            </div>
          </div>
          <RcProgressBar value={Math.min(100, count.value * 10)} status="primary" showValue />
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// 2. Core Primitives Mini-Demo (<Show>, <For>, <ErrorBoundary>, useId)
// ---------------------------------------------------------------------------

function ExplodingProbe({ explode }: { explode: boolean }) {
  if (explode) {
    throw new Error('Simulated widget failure caught cleanly by <ErrorBoundary>.');
  }
  return (
    <RcAlert status="success" title="Protected Subtree Healthy">
      No errors thrown. Trigger the fault button to see ErrorBoundary recovery in action.
    </RcAlert>
  );
}

export function PrimitivesMiniDemo() {
  const fieldId = useId();
  const showList = useSignal(true);
  const triggerCrash = useSignal(false);
  const items = useSignal([
    { id: 'sig', label: 'signal() / computed()' },
    { id: 'show', label: '<Show> & <For>' },
    { id: 'eb', label: '<ErrorBoundary> + useId()' },
  ]);

  return (
    <div class="nw-demo-box">
      <div class="nw-demo-box-header">
        <div class="nw-demo-box-title">
          <RcIcon name="shield" size="16px" status="primary" />
          <span>&lt;Show&gt;, &lt;For&gt;, &lt;ErrorBoundary&gt; &amp; useId()</span>
        </div>
        <RcBadge status="info" variant="outline" size="sm">useId: {fieldId}</RcBadge>
      </div>

      <div class="nw-row">
        <RcButton
          size="sm"
          variant="outline"
          status="secondary"
          onClick={() => {
            showList.value = !showList.value;
          }}
        >
          {showList.value ? 'Hide <Show> List' : 'Reveal <Show> List'}
        </RcButton>
        <RcButton
          size="sm"
          variant="outline"
          status="primary"
          onClick={() => {
            const nextNum = items.value.length + 1;
            items.value = [...items.value, { id: `item-${nextNum}`, label: `Dynamic Node #${nextNum}` }];
          }}
        >
          Append &lt;For&gt; Item
        </RcButton>
        <RcButton
          size="sm"
          variant="outline"
          status="danger"
          onClick={() => {
            triggerCrash.value = true;
          }}
        >
          Trigger Render Fault
        </RcButton>
      </div>

      <Show
        when={showList}
        fallback={<p class="nw-muted">List hidden via &lt;Show fallback=&#123;...&#125;&gt;.</p>}
      >
        <div class="nw-chip-list">
          <For each={items} keyFn={(item) => item.id}>
            {(item) => (
              <RcBadge status="primary" variant="outline">
                {item.label}
              </RcBadge>
            )}
          </For>
        </div>
      </Show>

      <ErrorBoundary
        resetKeys={[triggerCrash.value]}
        fallback={(err, reset) => (
          <RcAlert
            status="danger"
            title="ErrorBoundary Fallback Rendered"
            action="Recover"
            onAction={() => {
              triggerCrash.value = false;
              reset();
            }}
          >
            {err instanceof Error ? err.message : String(err)}
          </RcAlert>
        )}
      >
        <ExplodingProbe explode={triggerCrash.value} />
      </ErrorBoundary>
    </div>
  );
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

export function SchemaMiniDemo() {
  const service = useSignal('checkout-api');
  const email = useSignal('ops@nulweld.dev');
  const channel = useSignal('canary');
  const replicas = useSignal('4');
  const errors = useSignal<Array<{ property: string; message: string }>>([]);
  const validated = useSignal<string | null>(null);

  const runCheck = async () => {
    const dto = plainToInstance(QuickReleaseDto, {
      service: service.value,
      ownerEmail: email.value,
      channel: channel.value,
      replicas: replicas.value,
    });
    const issues = await validate(dto);
    if (issues.length > 0) {
      errors.value = issues.map((issue) => ({
        property: issue.property,
        message: Object.values(issue.constraints || {})[0] || 'Invalid value',
      }));
      validated.value = null;
    } else {
      errors.value = [];
      validated.value = JSON.stringify(dto);
    }
  };

  return (
    <div class="nw-demo-box">
      <div class="nw-demo-box-header">
        <div class="nw-demo-box-title">
          <RcIcon name="shield" size="16px" status="success" />
          <span>Live @nulweld/schema DTO Validator</span>
        </div>
        <RcButton size="sm" status="primary" onClick={runCheck}>
          Validate DTO
        </RcButton>
      </div>

      <div class="nw-form-grid-2">
        <RcField label="Service (@MinLength(3))">
          <RcInput
            size="sm"
            value={service.value}
            onInput={(ev: Event) => {
              service.value = readEvVal(ev);
            }}
          />
        </RcField>
        <RcField label="Owner (@IsEmail)">
          <RcInput
            size="sm"
            value={email.value}
            onInput={(ev: Event) => {
              email.value = readEvVal(ev);
            }}
          />
        </RcField>
        <RcField label="Channel (@IsEnum)">
          <RcSelect
            size="sm"
            value={channel.value}
            options={RELEASE_CHANNELS.map((c) => ({ value: c, label: c }))}
            onChange={(val: string) => {
              channel.value = val;
            }}
          />
        </RcField>
        <RcField label="Replicas (@ToNumber @Min(1) @Max(64))">
          <RcInput
            size="sm"
            value={replicas.value}
            onInput={(ev: Event) => {
              replicas.value = readEvVal(ev);
            }}
          />
        </RcField>
      </div>

      {errors.value.length > 0 ? (
        <RcAlert status="danger" title={`${errors.value.length} validation error(s)`}>
          {errors.value.map((e) => `${e.property}: ${e.message}`).join(' · ')}
        </RcAlert>
      ) : null}

      {validated.value ? (
        <RcAlert status="success" title="DTO Validated & Coerced">
          <span class="nw-mono">{validated.value}</span>
        </RcAlert>
      ) : null}
    </div>
  );
}

// ---------------------------------------------------------------------------
// 4. i18n Intl Mini-Demo
// ---------------------------------------------------------------------------

export function I18nMiniDemo() {
  const { locale, setLocale, formatCurrency, formatNumber, formatDate } = useI18n();
  const sampleDate = new Date('2026-06-15T10:30:00Z');

  return (
    <div class="nw-demo-box">
      <div class="nw-demo-box-header">
        <div class="nw-demo-box-title">
          <RcIcon name="globe" size="16px" status="info" />
          <span>Native Intl Reactivity ({locale.value.toUpperCase()})</span>
        </div>
        <div class="nw-row">
          {(['en', 'de', 'hr'] as const).map((code) => (
            <RcButton
              key={code}
              size="sm"
              variant={locale.value === code ? 'filled' : 'outline'}
              status={locale.value === code ? 'primary' : 'secondary'}
              onClick={() => setLocale(code)}
            >
              {code.toUpperCase()}
            </RcButton>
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
          <strong class="nw-stat-tile-val">{formatDate(sampleDate, { dateStyle: 'medium' })}</strong>
        </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// 5. Overlays (Toast + Dialog) Mini-Demo
// ---------------------------------------------------------------------------

export function OverlaysMiniDemo() {
  let toast: ReturnType<typeof useToast> | null = null;
  let dialog: ReturnType<typeof useDialog> | null = null;
  try {
    toast = useToast();
    dialog = useDialog();
  } catch {
    toast = null;
    dialog = null;
  }
  const lastDecision = useSignal<string>('No confirmation triggered yet.');

  return (
    <div class="nw-demo-box">
      <div class="nw-demo-box-header">
        <div class="nw-demo-box-title">
          <RcIcon name="bell" size="16px" status="primary" />
          <span>Native &lt;dialog&gt; &amp; Reactive Toast Service</span>
        </div>
        <RcBadge status="success" variant="outline" size="sm">Zero CDK</RcBadge>
      </div>

      <div class="nw-row">
        <RcButton
          size="sm"
          status="primary"
          onClick={() => {
            toast?.show({
              title: 'Nulweld UI Toast',
              message: 'Dispatched reactively via useToast() with zero external code.',
              status: 'info',
              durationMs: 3200,
            });
          }}
        >
          Trigger Toast
        </RcButton>
        <RcButton
          size="sm"
          variant="outline"
          status="secondary"
          onClick={async () => {
            if (!dialog) return;
            const ok = await dialog.confirm({
              title: 'Publish Zero-Dep Release?',
              message: 'This confirmation runs on the browser native <dialog> top layer.',
              confirmText: 'Confirm',
              cancelText: 'Cancel',
              status: 'primary',
            });
            lastDecision.value = ok ? 'Confirmed via native <dialog>!' : 'Cancelled by user.';
            if (ok) {
              toast?.show({
                title: 'Confirmed',
                message: 'Native <dialog> returned true.',
                status: 'success',
                durationMs: 2500,
              });
            }
          }}
        >
          Open Confirm Dialog
        </RcButton>
        <span class="nw-muted">{lastDecision.value}</span>
      </div>
    </div>
  );
}

export function DocEmbeddedDemo({ demoId }: { demoId: DocDemoId }) {
  switch (demoId) {
    case 'signals-counter':
      return <SignalsMiniDemo />;
    case 'core-primitives':
      return <PrimitivesMiniDemo />;
    case 'schema-dto':
      return <SchemaMiniDemo />;
    case 'i18n-intl':
      return <I18nMiniDemo />;
    case 'ui-overlays':
      return <OverlaysMiniDemo />;
    default:
      return null;
  }
}
