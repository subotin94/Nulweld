import { Component, Signal, Effect, signal, computed, effect, batch, untrack, inject } from '@nulweld/web';
import { ROUTER_TOKEN } from '@nulweld/router';
import { I18N_TOKEN } from '@nulweld/i18n';
import {
  IsEmail,
  IsEnum,
  IsInt,
  IsOptional,
  IsString,
  IsUrl,
  Max,
  Min,
  MinLength,
  ToNumber,
  Trim,
  classToSchema,
  plainToInstance,
  validate,
} from '@nulweld/schema';
import {
  NcAlert,
  NcBadge,
  NcButton,
  NcCard,
  NcField,
  NcIcon,
  NcInput,
  NcPaginator,
  NcSelect,
  NcSlider,
  NcTabs,
  NcToggle,
  THEME_TOKEN,
  TOAST_TOKEN,
} from '@nulweld/components';
import { CodeBlock } from '../components/code-block.tsx';
import { LinkButton } from '../components/link-button.tsx';
import { NpmIcon, getNpmPackageUrl } from '../components/github-icon.tsx';
import { PipelineSimulatorLab, WorkspaceBoundaryMiniDemo } from '../components/live-demos.tsx';
import { NULWELD_PACKAGES } from '../data/packages.ts';

function readEventValue(ev: unknown): string {
  if (typeof ev === 'string') return ev;
  return (ev as { target?: { value?: string } } | null)?.target?.value ?? '';
}

// ============================================================================
// LAB 1: Live Signals DAG Visualizer
// ============================================================================

@Component()
class SignalsDagLab extends Component {
  private readonly i18n = inject(I18N_TOKEN);

  @Signal() batching: boolean = true;
  @Signal() priceView: number = 120;
  @Signal() qtyView: number = 4;
  @Signal() taxRateView: number = 19;

  @Signal() subtotalVal: number = 480;
  @Signal() discountVal: number = 48;
  @Signal() taxVal: number = 82.08;
  @Signal() totalVal: number = 514.08;

  @Signal() evalCounts = { subtotal: 1, discount: 1, tax: 1, total: 1, effectRuns: 1 };
  @Signal() logs: string[] = [];

  private graph: {
    price: ReturnType<typeof signal<number>>;
    qty: ReturnType<typeof signal<number>>;
    taxRate: ReturnType<typeof signal<number>>;
    counts: { subtotal: number; discount: number; tax: number; total: number; effectRuns: number };
    dispose: () => void;
  } | null = null;

  afterViewInit() {
    const counts = { subtotal: 0, discount: 0, tax: 0, total: 0, effectRuns: 0 };
    const price = signal(120);
    const qty = signal(4);
    const taxRate = signal(19);

    const subtotal = computed(() => {
      counts.subtotal++;
      return price.value * qty.value;
    });

    const discount = computed(() => {
      counts.discount++;
      return subtotal.value >= 400 ? Math.round(subtotal.value * 0.1 * 100) / 100 : 0;
    });

    const tax = computed(() => {
      counts.tax++;
      const net = subtotal.value - discount.value;
      return Math.round(net * (taxRate.value / 100) * 100) / 100;
    });

    const total = computed(() => {
      counts.total++;
      return Math.round((subtotal.value - discount.value + tax.value) * 100) / 100;
    });

    const dispose = effect(() => {
      const sub = subtotal.value;
      const disc = discount.value;
      const tx = tax.value;
      const tot = total.value;
      counts.effectRuns++;

      const prevLogs = untrack(() => this.logs);
      batch(() => {
        this.subtotalVal = sub;
        this.discountVal = disc;
        this.taxVal = tx;
        this.totalVal = tot;
        this.evalCounts = { ...counts };
        this.logs = [
          `[run #${counts.effectRuns}] price=€${price.peek()}, qty=${qty.peek()}, tax=${taxRate.peek()}% -> total=€${tot.toFixed(2)}`,
          ...prevLogs.slice(0, 9),
        ];
      });
    });

    this.graph = { price, qty, taxRate, counts, dispose };
  }

  onDestroy() {
    if (this.graph) {
      this.graph.dispose();
      this.graph = null;
    }
  }

  private updateSingle(field: 'price' | 'qty' | 'taxRate', val: number) {
    if (field === 'price') this.priceView = val;
    if (field === 'qty') this.qtyView = val;
    if (field === 'taxRate') this.taxRateView = val;
    if (this.graph) this.graph[field].value = val;
  }

  private runBundleUpdate = () => {
    const nextPrice = this.priceView === 120 ? 185 : 120;
    const nextQty = this.qtyView === 4 ? 7 : 4;
    const nextTax = this.taxRateView === 19 ? 25 : 19;

    const g = this.graph;
    this.priceView = nextPrice;
    this.qtyView = nextQty;
    this.taxRateView = nextTax;

    if (!g) return;
    if (this.batching) {
      batch(() => {
        g.price.value = nextPrice;
        g.qty.value = nextQty;
        g.taxRate.value = nextTax;
      });
    } else {
      g.price.value = nextPrice;
      g.qty.value = nextQty;
      g.taxRate.value = nextTax;
    }
  };

  private resetCounters = () => {
    const g = this.graph;
    if (g) {
      g.counts.subtotal = 0;
      g.counts.discount = 0;
      g.counts.tax = 0;
      g.counts.total = 0;
      g.counts.effectRuns = 0;
    }
    this.evalCounts = { subtotal: 0, discount: 0, tax: 0, total: 0, effectRuns: 0 };
    this.logs = ['[reset] Counters zeroed — adjust any input or trigger a bundle write.'];
  };

  render() {
    const { t } = this.i18n;
    const c = this.evalCounts;

    return (
      <div class="nw-lab-stack">
        <div class="nw-lab-grid-2">
          <NcCard
            title="Reactive Signal Sources"
            subtitle="Adjust inputs or run a 3-write bundle with batch() enabled vs disabled."
            bordered
          >
            <div class="nw-stack">
              <NcField label={`price = €${this.priceView}`}>
                <NcSlider
                  value={this.priceView}
                  min={20}
                  max={300}
                  step={5}
                  showValue
                  unit=" EUR"
                  aria-label="Unit price signal"
                  onInput={(v: number) => this.updateSingle('price', v)}
                />
              </NcField>

              <NcField label={`qty = ${this.qtyView}`}>
                <NcSlider
                  value={this.qtyView}
                  min={1}
                  max={20}
                  step={1}
                  showValue
                  unit=" units"
                  aria-label="Quantity signal"
                  onInput={(v: number) => this.updateSingle('qty', v)}
                />
              </NcField>

              <NcField label={`taxRate = ${this.taxRateView}%`}>
                <NcSlider
                  value={this.taxRateView}
                  min={0}
                  max={30}
                  step={1}
                  showValue
                  unit="%"
                  aria-label="Tax rate signal"
                  onInput={(v: number) => this.updateSingle('taxRate', v)}
                />
              </NcField>

              <div class="nw-divider" />

              <NcToggle
                checked={this.batching}
                label={t('PLAYGROUND.SIGNALS_BATCH')}
                onChange={(checked: boolean) => {
                  this.batching = checked;
                }}
              />

              <div class="nw-row">
                <NcButton status="primary" size="sm" onClick={this.runBundleUpdate}>
                  <NcIcon name="zap" size="14px" />
                  <span>{t('PLAYGROUND.SIGNALS_PROMO')}</span>
                </NcButton>
                <NcButton variant="outline" status="secondary" size="sm" onClick={this.resetCounters}>
                  {t('PLAYGROUND.SIGNALS_RESET')}
                </NcButton>
              </div>

              <NcAlert status="info" title={this.batching ? 'batch() ON -> 1 effect flush' : 'batch() OFF -> 3 sequential effect flushes'}>
                Toggle batch() and click "{t('PLAYGROUND.SIGNALS_PROMO')}" to watch the effect() run counter compare coalesced vs eager propagation.
              </NcAlert>
            </div>
          </NcCard>

          <NcCard
            title="Diamond Dependency Graph (Inline SVG)"
            subtitle="Glitch-free topological propagation from signals -> computed() -> effect()."
            bordered
          >
            <div class="nw-dag-svg-wrap">
              <svg
                viewBox="0 0 640 310"
                class="nw-dag-svg"
                role="img"
                aria-label="Signals reactive diamond dependency graph"
              >
                {/* Edges */}
                <g class="nw-dag-edges">
                  <line x1="150" y1="54" x2="250" y2="95" />
                  <line x1="150" y1="150" x2="250" y2="115" />
                  <line x1="150" y1="246" x2="250" y2="230" />
                  <line x1="395" y1="105" x2="475" y2="75" />
                  <line x1="395" y1="115" x2="320" y2="195" />
                  <line x1="395" y1="230" x2="475" y2="205" />
                  <line x1="550" y1="105" x2="550" y2="170" />
                </g>

                {/* Column 1: Signals */}
                <g class="nw-dag-node nw-dag-node--signal">
                  <rect x="14" y="24" width="136" height="60" rx="8" />
                  <text x="26" y="46" class="nw-dag-kicker">signal()</text>
                  <text x="26" y="69" class="nw-dag-val">price = €{this.priceView}</text>
                </g>
                <g class="nw-dag-node nw-dag-node--signal">
                  <rect x="14" y="120" width="136" height="60" rx="8" />
                  <text x="26" y="142" class="nw-dag-kicker">signal()</text>
                  <text x="26" y="165" class="nw-dag-val">qty = {this.qtyView}</text>
                </g>
                <g class="nw-dag-node nw-dag-node--signal">
                  <rect x="14" y="216" width="136" height="60" rx="8" />
                  <text x="26" y="238" class="nw-dag-kicker">signal()</text>
                  <text x="26" y="261" class="nw-dag-val">tax = {this.taxRateView}%</text>
                </g>

                {/* Column 2: Intermediate computed */}
                <g class="nw-dag-node nw-dag-node--computed">
                  <rect x="250" y="70" width="146" height="68" rx="8" />
                  <text x="262" y="92" class="nw-dag-kicker">computed · {c.subtotal}x</text>
                  <text x="262" y="116" class="nw-dag-val">sub = €{this.subtotalVal.toFixed(0)}</text>
                </g>
                <g class="nw-dag-node nw-dag-node--computed">
                  <rect x="250" y="196" width="146" height="68" rx="8" />
                  <text x="262" y="218" class="nw-dag-kicker">computed · {c.tax}x</text>
                  <text x="262" y="242" class="nw-dag-val">tax = €{this.taxVal.toFixed(2)}</text>
                </g>

                {/* Column 3: Discount + Total Effect */}
                <g class="nw-dag-node nw-dag-node--computed">
                  <rect x="475" y="38" width="150" height="68" rx="8" />
                  <text x="487" y="60" class="nw-dag-kicker">computed · {c.discount}x</text>
                  <text x="487" y="84" class="nw-dag-val">disc = -€{this.discountVal.toFixed(0)}</text>
                </g>
                <g class="nw-dag-node nw-dag-node--effect">
                  <rect x="475" y="170" width="150" height="82" rx="8" />
                  <text x="487" y="192" class="nw-dag-kicker">effect() · {c.effectRuns} runs</text>
                  <text x="487" y="218" class="nw-dag-val">€{this.totalVal.toFixed(2)}</text>
                  <text x="487" y="238" class="nw-dag-sub">total() evals: {c.total}</text>
                </g>
              </svg>
            </div>

            <div class="nw-dag-log">
              <div class="nw-row-between">
                <span class="nw-eyebrow-sm">Effect Execution Log</span>
                <NcButton
                  variant="ghost"
                  status="secondary"
                  size="sm"
                  onClick={() => {
                    this.logs = [];
                  }}
                >
                  {t('PLAYGROUND.SIGNALS_CLEAR_LOG')}
                </NcButton>
              </div>
              <ul class="nw-log-list">
                {this.logs.length === 0 ? (
                  <li class="nw-log-item nw-muted">No runs recorded yet.</li>
                ) : (
                  this.logs.map((line, i) => (
                    <li key={`${i}-${line}`} class="nw-log-item nw-mono">
                      {line}
                    </li>
                  ))
                )}
              </ul>
            </div>
          </NcCard>
        </div>
      </div>
    );
  }
}

// ============================================================================
// LAB 2: Live Schema & DTO Validator
// ============================================================================

const DEPLOY_TIERS = ['staging', 'canary', 'production'] as const;

export class DeploymentSpecDto {
  @Trim()
  @IsString()
  @MinLength(3)
  serviceName!: string;

  @Trim()
  @IsEmail()
  ownerEmail!: string;

  @IsEnum(DEPLOY_TIERS)
  tier: 'staging' | 'canary' | 'production' = 'production';

  @ToNumber()
  @IsInt()
  @Min(1)
  @Max(64)
  replicas: number = 4;

  @IsOptional()
  @IsUrl()
  webhookUrl?: string;
}

const DEPLOYMENT_JSON_SCHEMA = JSON.stringify(
  classToSchema(DeploymentSpecDto).toJsonSchema({ includeSchema: true }),
  null,
  2,
);

@Component()
class SchemaValidatorLab extends Component {
  private readonly i18n = inject(I18N_TOKEN);

  @Signal() serviceName: string = 'payments-gateway';
  @Signal() ownerEmail: string = 'release@nulweld.dev';
  @Signal() tier: string = 'production';
  @Signal() replicas: string = '6';
  @Signal() webhookUrl: string = 'https://hooks.nulweld.dev/deploy';
  @Signal() result: {
    ok: boolean;
    instance: Record<string, unknown>;
    errors: Array<{ property: string; constraints: string[] }>;
  } | null = null;

  afterViewInit() {
    void this.runValidation();
  }

  private runValidation = async () => {
    const raw: Record<string, unknown> = {
      serviceName: this.serviceName,
      ownerEmail: this.ownerEmail,
      tier: this.tier,
      replicas: this.replicas,
    };
    if (this.webhookUrl.trim()) {
      raw.webhookUrl = this.webhookUrl.trim();
    }
    const inst = plainToInstance(DeploymentSpecDto, raw);
    const errs = await validate(inst);
    this.result = {
      ok: errs.length === 0,
      instance: { ...inst },
      errors: errs.map((e) => ({
        property: e.property,
        constraints: Object.values(e.constraints || {}),
      })),
    };
  };

  private applyPreset(preset: 'valid' | 'invalid' | 'coerce') {
    if (preset === 'valid') {
      this.serviceName = 'payments-gateway';
      this.ownerEmail = 'release@nulweld.dev';
      this.tier = 'production';
      this.replicas = '6';
      this.webhookUrl = 'https://hooks.nulweld.dev/deploy';
    } else if (preset === 'invalid') {
      this.serviceName = 'x';
      this.ownerEmail = 'not-an-email';
      this.tier = 'invalid-tier';
      this.replicas = '999';
      this.webhookUrl = 'javascript:alert(1)';
    } else {
      this.serviceName = '   edge-worker-eu   ';
      this.ownerEmail = '  sre@nulweld.dev  ';
      this.tier = 'canary';
      this.replicas = '12';
      this.webhookUrl = '';
    }
    void this.runValidation();
  }

  render() {
    const { t } = this.i18n;

    return (
      <div class="nw-lab-grid-2">
        <NcCard
          title="DTO Payload Input"
          subtitle="Validated live in the browser using @nulweld/schema plainToInstance() + validate()."
          bordered
        >
          <div class="nw-stack">
            <div class="nw-row">
              <NcButton size="sm" variant="outline" status="success" onClick={() => this.applyPreset('valid')}>
                {t('PLAYGROUND.SCHEMA_PRESET_VALID')}
              </NcButton>
              <NcButton size="sm" variant="outline" status="danger" onClick={() => this.applyPreset('invalid')}>
                {t('PLAYGROUND.SCHEMA_PRESET_INVALID')}
              </NcButton>
              <NcButton size="sm" variant="outline" status="info" onClick={() => this.applyPreset('coerce')}>
                {t('PLAYGROUND.SCHEMA_PRESET_COERCE')}
              </NcButton>
            </div>

            <NcField label="serviceName (@Trim @IsString @MinLength(3))">
              <NcInput
                value={this.serviceName}
                onInput={(ev: Event) => {
                  this.serviceName = readEventValue(ev);
                }}
              />
            </NcField>

            <NcField label="ownerEmail (@Trim @IsEmail)">
              <NcInput
                value={this.ownerEmail}
                onInput={(ev: Event) => {
                  this.ownerEmail = readEventValue(ev);
                }}
              />
            </NcField>

            <div class="nw-form-grid-2">
              <NcField label="tier (@IsEnum)">
                <NcSelect
                  value={this.tier}
                  options={[
                    ...DEPLOY_TIERS.map((v) => ({ value: v, label: v })),
                    { value: 'invalid-tier', label: 'invalid-tier (test fail)' },
                  ]}
                  onChange={(val: string) => {
                    this.tier = val;
                  }}
                />
              </NcField>

              <NcField label="replicas (@ToNumber @IsInt @Min(1) @Max(64))">
                <NcInput
                  value={this.replicas}
                  onInput={(ev: Event) => {
                    this.replicas = readEventValue(ev);
                  }}
                />
              </NcField>
            </div>

            <NcField label="webhookUrl (@IsOptional @IsUrl)">
              <NcInput
                value={this.webhookUrl}
                placeholder="https://hooks.nulweld.dev/deploy"
                onInput={(ev: Event) => {
                  this.webhookUrl = readEventValue(ev);
                }}
              />
            </NcField>

            <NcButton status="primary" onClick={this.runValidation}>
              <NcIcon name="shield" size="15px" />
              <span>{t('PLAYGROUND.SCHEMA_VALIDATE')}</span>
            </NcButton>
          </div>
        </NcCard>

        <div class="nw-stack">
          <NcCard
            title="Validation Diagnostics & Coerced Instance"
            subtitle="Exact ClassValidationError diagnostics returned by validate(dto)."
            bordered
          >
            {this.result ? (
              this.result.ok ? (
                <div class="nw-stack">
                  <NcAlert status="success" title="0 Validation Issues">
                    Payload transformed cleanly into a typed DeploymentSpecDto instance.
                  </NcAlert>
                  <CodeBlock
                    compact
                    title="Coerced DeploymentSpecDto"
                    language="json"
                    code={JSON.stringify(this.result.instance, null, 2)}
                  />
                </div>
              ) : (
                <div class="nw-stack">
                  <NcAlert status="danger" title={`${this.result.errors.length} Property Violation(s)`}>
                    Fix the highlighted fields or try a valid preset.
                  </NcAlert>
                  <div class="nw-error-list">
                    {this.result.errors.map((err) => (
                      <div key={err.property} class="nw-error-row">
                        <NcBadge status="danger" size="sm">{err.property}</NcBadge>
                        <span>{err.constraints.join(' · ')}</span>
                      </div>
                    ))}
                  </div>
                </div>
              )
            ) : null}
          </NcCard>

          <CodeBlock
            compact
            title="classToSchema(DeploymentSpecDto).toJsonSchema()"
            language="json"
            code={DEPLOYMENT_JSON_SCHEMA}
          />
        </div>
      </div>
    );
  }
}

// ============================================================================
// LAB 3: 775-Token Fluent Theme Explorer
// ============================================================================

type TokenCategory = 'all' | 'color' | 'surface' | 'typography' | 'spacing' | 'shadow' | 'component';

interface TokenItem {
  readonly name: string;
  readonly lightValue: string;
  readonly darkValue?: string;
  readonly category: Exclude<TokenCategory, 'all'>;
}

const FALLBACK_TOKENS: readonly TokenItem[] = [
  { name: '--color-primary-default', lightValue: 'var(--color-primary-500)', darkValue: 'var(--color-primary-400)', category: 'color' },
  { name: '--color-primary-hover', lightValue: 'var(--color-primary-600)', darkValue: 'var(--color-primary-300)', category: 'color' },
  { name: '--color-primary-transparent-default', lightValue: 'rgba(0, 120, 212, 0.08)', darkValue: 'rgba(91, 163, 230, 0.1)', category: 'color' },
  { name: '--color-success-default', lightValue: 'var(--color-success-500)', darkValue: 'var(--color-success-400)', category: 'color' },
  { name: '--color-warning-default', lightValue: 'var(--color-warning-500)', darkValue: 'var(--color-warning-400)', category: 'color' },
  { name: '--color-danger-default', lightValue: 'var(--color-danger-500)', darkValue: 'var(--color-danger-400)', category: 'color' },
  { name: '--color-info-default', lightValue: 'var(--color-info-500)', darkValue: 'var(--color-info-400)', category: 'color' },
  { name: '--background-basic-color-1', lightValue: 'var(--color-basic-100)', darkValue: 'var(--color-basic-1000)', category: 'surface' },
  { name: '--background-basic-color-2', lightValue: 'var(--color-basic-200)', darkValue: 'var(--color-basic-900)', category: 'surface' },
  { name: '--background-basic-color-3', lightValue: 'var(--color-basic-300)', darkValue: 'var(--color-basic-800)', category: 'surface' },
  { name: '--text-basic-color', lightValue: 'var(--color-basic-1000)', darkValue: 'var(--color-basic-200)', category: 'surface' },
  { name: '--text-hint-color', lightValue: 'var(--color-basic-600)', darkValue: 'var(--color-basic-500)', category: 'surface' },
  { name: '--border-basic-color', lightValue: 'var(--color-basic-400)', darkValue: 'var(--color-basic-800)', category: 'surface' },
  { name: '--font-family-primary', lightValue: "'Segoe UI', sans-serif", category: 'typography' },
  { name: '--font-family-mono', lightValue: "'Cascadia Code', 'Fira Code', monospace", category: 'typography' },
  { name: '--font-size-xs', lightValue: '0.75rem', category: 'typography' },
  { name: '--font-size-sm', lightValue: '0.875rem', category: 'typography' },
  { name: '--font-size-md', lightValue: '0.9375rem', category: 'typography' },
  { name: '--font-size-2xl', lightValue: '1.5rem', category: 'typography' },
  { name: '--spacing-xs', lightValue: '0.25rem', category: 'spacing' },
  { name: '--spacing-sm', lightValue: '0.5rem', category: 'spacing' },
  { name: '--spacing-md', lightValue: '1rem', category: 'spacing' },
  { name: '--spacing-lg', lightValue: '1.5rem', category: 'spacing' },
  { name: '--spacing-xl', lightValue: '2rem', category: 'spacing' },
  { name: '--border-radius', lightValue: '4px', category: 'spacing' },
  { name: '--radius-lg', lightValue: '8px', category: 'spacing' },
  { name: '--radius-xl', lightValue: '12px', category: 'spacing' },
  { name: '--shadow-sm', lightValue: '0 0.8px 1.8px rgba(0,0,0,0.108)', category: 'shadow' },
  { name: '--shadow-md', lightValue: '0 3.2px 7.2px rgba(0,0,0,0.132)', category: 'shadow' },
  { name: '--shadow-lg', lightValue: '0 6.4px 14.4px rgba(0,0,0,0.132)', category: 'shadow' },
  { name: '--button-filled-primary-background-color', lightValue: 'var(--color-primary-default)', category: 'component' },
  { name: '--card-background-color', lightValue: 'var(--background-basic-color-1)', category: 'component' },
  { name: '--tree-row-selected-background', lightValue: 'var(--color-primary-transparent-default)', category: 'component' },
  { name: '--datepicker-day-selected-background', lightValue: 'var(--color-primary-default)', category: 'component' },
];

function classifyToken(name: string): Exclude<TokenCategory, 'all'> {
  if (name.startsWith('--color-')) return 'color';
  if (
    name.startsWith('--background-') ||
    name.startsWith('--text-') ||
    name.startsWith('--border-') ||
    name.startsWith('--divider-') ||
    name.startsWith('--focus-') ||
    name.startsWith('--outline-')
  ) {
    return 'surface';
  }
  if (name.startsWith('--font-') || name.startsWith('--line-height-')) return 'typography';
  if (name.startsWith('--spacing-') || name.startsWith('--radius-')) return 'spacing';
  if (name.startsWith('--shadow') || name.startsWith('--transition-')) return 'shadow';
  return 'component';
}

function parseTokensCss(cssText: string): TokenItem[] {
  const darkIdx = cssText.indexOf('.nc-theme-dark');
  const lightBlock = darkIdx >= 0 ? cssText.slice(0, darkIdx) : cssText;
  const darkBlock = darkIdx >= 0 ? cssText.slice(darkIdx) : '';

  const darkMap = new Map<string, string>();
  for (const m of darkBlock.matchAll(/(--[a-z0-9-]+)\s*:\s*([^;]+);/gi)) {
    darkMap.set(m[1], m[2].trim());
  }

  const seen = new Map<string, TokenItem>();
  for (const m of lightBlock.matchAll(/(--[a-z0-9-]+)\s*:\s*([^;]+);/gi)) {
    const name = m[1];
    if (!seen.has(name)) {
      seen.set(name, {
        name,
        lightValue: m[2].trim(),
        darkValue: darkMap.get(name),
        category: classifyToken(name),
      });
    }
  }
  return [...seen.values()];
}

function isColorLikeToken(tok: TokenItem): boolean {
  const n = tok.name;
  const v = tok.lightValue.toLowerCase();
  if (n.includes('color') || n.includes('background') || n.includes('accent') || n.includes('tint')) {
    return !n.includes('shadow');
  }
  return v.startsWith('#') || v.startsWith('rgb') || v.startsWith('var(--color-');
}

@Component()
class TokenExplorerLab extends Component {
  private readonly i18n = inject(I18N_TOKEN);
  private readonly themeService = inject(THEME_TOKEN);
  private readonly toast = inject(TOAST_TOKEN, { optional: true });

  @Signal() tokens: readonly TokenItem[] = FALLBACK_TOKENS;
  @Signal() loadedFull: boolean = false;
  @Signal() loadNote: string | null = null;
  @Signal() query: string = '';
  @Signal() category: TokenCategory = 'all';
  @Signal() pageIndex: number = 0;
  @Signal() pageSize: number = 36;

  private cancelled: boolean = false;

  afterViewInit() {
    if (typeof fetch !== 'function') return;
    this.cancelled = false;
    fetch('/packages/styles/tokens.css')
      .then((res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return res.text();
      })
      .then((css) => {
        if (this.cancelled) return;
        const parsed = parseTokensCss(css);
        if (parsed.length > 0) {
          this.tokens = parsed;
          this.loadedFull = true;
        }
      })
      .catch(() => {
        if (!this.cancelled) {
          this.loadNote = 'Showing curated SSR/offline core token subset.';
        }
      });
  }

  onDestroy() {
    this.cancelled = true;
  }

  private copyToken(name: string) {
    const expr = `var(${name})`;
    if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      navigator.clipboard.writeText(expr).catch(() => {});
    }
    this.toast?.show({
      title: this.i18n.t('SITE.COPY_TOAST_TITLE'),
      message: expr,
      status: 'success',
      durationMs: 2000,
    });
  }

  render() {
    const { t } = this.i18n;
    const { theme, toggleTheme } = this.themeService;

    const q = this.query.trim().toLowerCase();
    const filtered = this.tokens.filter((tok) => {
      if (this.category !== 'all' && tok.category !== this.category) return false;
      if (q && !tok.name.toLowerCase().includes(q) && !tok.lightValue.toLowerCase().includes(q)) return false;
      return true;
    });

    const safePage = Math.min(this.pageIndex, Math.max(0, Math.ceil(filtered.length / this.pageSize) - 1));
    const slice = filtered.slice(safePage * this.pageSize, (safePage + 1) * this.pageSize);
    const isDark = theme.value === 'dark';

    return (
      <div class="nw-lab-stack">
        <div class="nw-token-toolbar">
          <div class="nw-token-search-wrap">
            <NcInput
              value={this.query}
              placeholder={t('PLAYGROUND.TOKENS_SEARCH')}
              aria-label="Search CSS tokens"
              onInput={(ev: Event) => {
                this.query = readEventValue(ev);
                this.pageIndex = 0;
              }}
            />
          </div>
          <div class="nw-row">
            <NcBadge status="primary" variant="outline">
              {filtered.length} / {this.loadedFull ? this.tokens.length : 775} tokens
            </NcBadge>
            <NcButton variant="outline" status="secondary" size="sm" onClick={() => toggleTheme()}>
              <NcIcon name={isDark ? 'sun' : 'moon'} size="14px" />
              <span>{isDark ? 'Preview Light' : 'Preview Dark'}</span>
            </NcButton>
          </div>
        </div>

        <div class="nw-filter-pills" role="group" aria-label="Filter token category">
          {(
            [
              ['all', 'All'],
              ['color', 'Palette Colors'],
              ['surface', 'Surfaces & Borders'],
              ['typography', 'Typography'],
              ['spacing', 'Spacing & Radii'],
              ['shadow', 'Shadows & Motion'],
              ['component', 'Component Tokens'],
            ] as const
          ).map(([cat, label]) => (
            <button
              key={cat}
              type="button"
              class={this.category === cat ? 'nw-filter-pill nw-filter-pill--active' : 'nw-filter-pill'}
              aria-pressed={this.category === cat ? 'true' : 'false'}
              onClick={() => {
                this.category = cat;
                this.pageIndex = 0;
              }}
            >
              {label}
            </button>
          ))}
        </div>

        {this.loadNote ? (
          <NcAlert status="info" title="Fallback Token Snapshot">
            {this.loadNote}
          </NcAlert>
        ) : null}

        <p class="nw-muted">{t('PLAYGROUND.TOKENS_CLICK_COPY')}</p>

        <div class="nw-tokens-grid">
          {slice.map((tok) => {
            const isColor = isColorLikeToken(tok);
            const isShadow = tok.name.includes('shadow');
            const isRadius = tok.name.includes('radius');
            const isSpacing = tok.name.startsWith('--spacing-');
            const activeVal = isDark && tok.darkValue ? tok.darkValue : tok.lightValue;

            return (
              <button
                key={tok.name}
                type="button"
                class="nw-token-card"
                onClick={() => this.copyToken(tok.name)}
                title={`Copy var(${tok.name})`}
              >
                <div class="nw-token-preview">
                  {isColor ? (
                    <span class="nw-token-swatch" style={{ background: `var(${tok.name})` }} />
                  ) : isShadow ? (
                    <span class="nw-token-shadow-box" style={{ boxShadow: `var(${tok.name})` }} />
                  ) : isRadius ? (
                    <span class="nw-token-radius-box" style={{ borderRadius: `var(${tok.name})` }} />
                  ) : isSpacing ? (
                    <span class="nw-token-spacing-bar" style={{ width: `var(${tok.name})` }} />
                  ) : (
                    <span class="nw-token-aa">Aa</span>
                  )}
                </div>
                <div class="nw-token-meta">
                  <span class="nw-token-name">{tok.name}</span>
                  <span class="nw-token-val">{activeVal}</span>
                </div>
              </button>
            );
          })}
        </div>

        {filtered.length > this.pageSize ? (
          <NcPaginator
            length={filtered.length}
            pageIndex={safePage}
            pageSize={this.pageSize}
            pageSizeOptions={[24, 36, 72]}
            onPageChange={(ev) => {
              this.pageIndex = ev.pageIndex;
              this.pageSize = ev.pageSize;
            }}
          />
        ) : null}
      </div>
    );
  }
}

// ============================================================================
// LAB 4: Interactive 12-Package Architecture Graph
// ============================================================================

const LAYER_META: readonly { id: 'browser' | 'isomorphic' | 'backend' | 'tooling'; title: string; subtitle: string }[] = [
  { id: 'browser', title: 'Browser & SSR Runtime (6)', subtitle: 'Zero node:* built-ins · Runs natively via Import Maps' },
  { id: 'isomorphic', title: 'Isomorphic Layer (1)', subtitle: 'Shared between Browser TSX forms and Node 24 HTTP controllers' },
  { id: 'backend', title: 'Node 24 Backend Runtime (4)', subtitle: 'NestJS-style DI, Data Mapper ORM, DevTools & RBAC Admin' },
  { id: 'tooling', title: 'CLI & Zero-Dep Compilers (1)', subtitle: 'Native TSX, Decorator & SCSS compilers, dev proxy, build & audit' },
];

@Component()
class ArchitectureGraphLab extends Component {
  private readonly i18n = inject(I18N_TOKEN);
  @Signal() selectedId: string = 'core';

  render() {
    const { t } = this.i18n;
    const selectedPkg = NULWELD_PACKAGES.find((p) => p.id === this.selectedId) ?? NULWELD_PACKAGES[0];
    const upstreamSet = new Set(selectedPkg.dependsOn);
    const downstreamSet = new Set(
      NULWELD_PACKAGES.filter((p) => p.dependsOn.includes(selectedPkg.id)).map((p) => p.id),
    );

    return (
      <div class="nw-lab-stack">
        <div class="nw-arch-lab-grid">
          <div class="nw-arch-layers">
            <p class="nw-muted">{t('PLAYGROUND.ARCH_CLICK_HINT')}</p>
            {LAYER_META.map((layer) => {
              const pkgs = NULWELD_PACKAGES.filter((p) => p.layer === layer.id);
              return (
                <div key={layer.id} class="nw-arch-layer">
                  <div class="nw-arch-layer-head">
                    <strong>{layer.title}</strong>
                    <span class="nw-muted">{layer.subtitle}</span>
                  </div>
                  <div class="nw-arch-nodes">
                    {pkgs.map((pkg) => {
                      const isSelected = pkg.id === selectedPkg.id;
                      const isUp = upstreamSet.has(pkg.id);
                      const isDown = downstreamSet.has(pkg.id);
                      const cls = [
                        'nw-arch-node',
                        isSelected ? 'nw-arch-node--selected' : '',
                        isUp ? 'nw-arch-node--upstream' : '',
                        isDown ? 'nw-arch-node--downstream' : '',
                      ]
                        .filter(Boolean)
                        .join(' ');
                      return (
                        <button
                          key={pkg.id}
                          type="button"
                          class={cls}
                          aria-pressed={isSelected ? 'true' : 'false'}
                          onClick={() => {
                            this.selectedId = pkg.id;
                          }}
                        >
                          <NcIcon name={pkg.icon} size="16px" status={isSelected ? 'primary' : 'secondary'} />
                          <span class="nw-arch-node-name">{pkg.name}</span>
                          {isUp ? <NcBadge size="sm" status="warning" variant="outline">dep</NcBadge> : null}
                          {isDown ? <NcBadge size="sm" status="info" variant="outline">consumer</NcBadge> : null}
                        </button>
                      );
                    })}
                  </div>
                </div>
              );
            })}
          </div>

          <NcCard
            title={selectedPkg.name}
            subtitle={`${selectedPkg.dir} · ${selectedPkg.runtime}`}
            status={selectedPkg.badgeStatus}
            bordered
            shadow
            class="nw-arch-inspector"
          >
            <div class="nw-stack">
              <div class="nw-row">
                <NcBadge status="success" variant="outline" size="sm">0 External Deps</NcBadge>
                <NcBadge status={selectedPkg.badgeStatus} variant="outline" size="sm">{selectedPkg.runtime}</NcBadge>
              </div>

              <p class="nw-doc-p">{selectedPkg.summary}</p>

              <div>
                <div class="nw-eyebrow-sm">Internal Dependencies ({selectedPkg.dependsOn.length})</div>
                <div class="nw-row">
                  {selectedPkg.dependsOn.length === 0 ? (
                    <span class="nw-muted">Standalone leaf package (zero sibling imports)</span>
                  ) : (
                    selectedPkg.dependsOn.map((depId) => {
                      const dep = NULWELD_PACKAGES.find((p) => p.id === depId);
                      return (
                        <NcButton
                          key={depId}
                          size="sm"
                          variant="outline"
                          status="warning"
                          onClick={() => {
                            this.selectedId = depId;
                          }}
                        >
                          {dep?.name ?? depId}
                        </NcButton>
                      );
                    })
                  )}
                </div>
              </div>

              <div>
                <div class="nw-eyebrow-sm">Downstream Consumers ({downstreamSet.size})</div>
                <div class="nw-row">
                  {downstreamSet.size === 0 ? (
                    <span class="nw-muted">Top-level application package</span>
                  ) : (
                    [...downstreamSet].map((cid) => {
                      const consumer = NULWELD_PACKAGES.find((p) => p.id === cid);
                      return (
                        <NcButton
                          key={cid}
                          size="sm"
                          variant="outline"
                          status="info"
                          onClick={() => {
                            this.selectedId = cid;
                          }}
                        >
                          {consumer?.name ?? cid}
                        </NcButton>
                      );
                    })
                  )}
                </div>
              </div>

              <div>
                <div class="nw-eyebrow-sm">Key Exports</div>
                <div class="nw-chip-list">
                  {selectedPkg.keyExports.map((exp) => (
                    <code key={exp} class="nw-inline-code">{exp}</code>
                  ))}
                </div>
              </div>

              <div class="nw-row">
                <LinkButton to={`/docs/${selectedPkg.docSlug}`} status="primary" size="sm">
                  <NcIcon name="book" size="14px" />
                  <span>Read Documentation</span>
                </LinkButton>
                {selectedPkg.routeLink ? (
                  <LinkButton to={selectedPkg.routeLink} variant="outline" status="secondary" size="sm">
                    <span>Open Live View</span>
                  </LinkButton>
                ) : null}
                <a
                  href={getNpmPackageUrl(selectedPkg.name)}
                  target="_blank"
                  rel="noopener noreferrer"
                  ncButton=""
                  class="nc-button nc-button-outline nc-button-secondary nc-button-sm nw-pkg-inspector-npm"
                  aria-label={`${t('PLAYGROUND.VIEW_ON_NPM')}: ${selectedPkg.name}`}
                >
                  <NpmIcon size={14} />
                  <span>{t('PLAYGROUND.VIEW_ON_NPM')}</span>
                </a>
              </div>
            </div>
          </NcCard>
        </div>

        <WorkspaceBoundaryMiniDemo />
      </div>
    );
  }
}

// ============================================================================
// Playground Page Wrapper
// ============================================================================

const VALID_TABS = new Set(['signals', 'schema', 'pipeline', 'tokens', 'architecture']);

function resolveTabFromQuery(query: Record<string, string | string[]> | undefined): string {
  const rawTab = Array.isArray(query?.tab) ? query.tab[0] : query?.tab;
  return rawTab && VALID_TABS.has(rawTab) ? rawTab : 'signals';
}

@Component()
export class PlaygroundPage extends Component {
  private readonly i18n = inject(I18N_TOKEN);
  private readonly router = inject(ROUTER_TOKEN);

  @Signal() activeTab: string = 'signals';

  onInit() {
    this.activeTab = resolveTabFromQuery(this.router.current.peek().query);
  }

  @Effect()
  syncTabWithRoute() {
    const nextTab = resolveTabFromQuery(this.router.current.value.query);
    if (nextTab !== untrack(() => this.activeTab)) {
      this.activeTab = nextTab;
    }
  }

  render() {
    const { t } = this.i18n;
    const tabs = [
      {
        id: 'signals',
        label: t('PLAYGROUND.TAB_SIGNALS'),
        icon: 'zap',
        content: () => <SignalsDagLab />,
      },
      {
        id: 'schema',
        label: t('PLAYGROUND.TAB_SCHEMA'),
        icon: 'shield',
        content: () => <SchemaValidatorLab />,
      },
      {
        id: 'pipeline',
        label: t('PLAYGROUND.TAB_PIPELINE'),
        icon: 'server',
        content: () => <div class="nw-lab-stack"><PipelineSimulatorLab /></div>,
      },
      {
        id: 'tokens',
        label: t('PLAYGROUND.TAB_TOKENS'),
        icon: 'palette',
        content: () => <TokenExplorerLab />,
      },
      {
        id: 'architecture',
        label: t('PLAYGROUND.TAB_ARCH'),
        icon: 'layers',
        content: () => <ArchitectureGraphLab />,
      },
    ];

    return (
      <div class="nw-container nw-page">
        <header class="nw-page-header">
          <div class="nw-row">
            <NcBadge status="primary" variant="outline" size="sm">Interactive Labs</NcBadge>
            <NcBadge status="success" variant="outline" size="sm">Runs 100% in Browser</NcBadge>
          </div>
          <h1 class="nw-page-title">{t('PLAYGROUND.TITLE')}</h1>
          <p class="nw-page-subtitle">{t('PLAYGROUND.SUBTITLE')}</p>
        </header>

        <NcTabs
          tabs={tabs}
          activeId={this.activeTab}
          size="md"
          onChange={(id: string) => {
            this.router.replace(`/playground?tab=${id}`);
            this.activeTab = id;
          }}
        />
      </div>
    );
  }
}

export default PlaygroundPage;
