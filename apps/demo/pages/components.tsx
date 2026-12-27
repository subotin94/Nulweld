import { Component, Signal, inject, signal } from '@nulweld/web';
import { Link, ROUTER_TOKEN } from '@nulweld/router';
import { I18N_TOKEN } from '@nulweld/i18n';
import {
  RcAccordion,
  RcAlert,
  RcAutocomplete,
  RcBadge,
  RcButton,
  RcCard,
  RcCheckbox,
  RcChip,
  RcDatepicker,
  RcField,
  RcFileUpload,
  RcIcon,
  RC_ICON_NAMES,
  RcInfiniteScroll,
  RcInput,
  RcLayout,
  RcMenu,
  RcNavbar,
  RcNavbarActions,
  RcNavbarBrand,
  RcNavbarSpacer,
  RcPaginator,
  RcProgressBar,
  RcRadioGroup,
  RcSelect,
  RcSlider,
  RcSpinner,
  RcTable,
  RcTabs,
  RcToggle,
  RcTooltip,
  RcTree,
  RcVirtualScroll,
  DIALOG_TOKEN,
  TOAST_TOKEN,
} from '@nulweld/ui';
import { CodeBlock } from '../components/code-block.tsx';
import {
  COMPONENTS_CATALOG,
  COMPONENT_CATEGORIES,
  getComponentBySlug,
} from '../data/components-catalog.ts';
import type { ComponentCatalogItem, ComponentCategory } from '../data/components-catalog.ts';
import { NotFoundPage } from './not-found.tsx';

function readVal(ev: unknown): string {
  if (typeof ev === 'string') return ev;
  return (ev as { target?: { value?: string } } | null)?.target?.value ?? '';
}

const AUTOCOMPLETE_OPTIONS = [
  { value: '@nulweld/web', label: '@nulweld/web — Signals, VDOM & SSR', icon: 'zap' },
  { value: '@nulweld/ui', label: '@nulweld/ui — 30 Fluent Components', icon: 'cube' },
  { value: '@nulweld/styles', label: '@nulweld/styles — 775 CSS Tokens', icon: 'palette' },
  { value: '@nulweld/schema', label: '@nulweld/schema — Isomorphic DTOs', icon: 'shield' },
  { value: '@nulweld/server', label: '@nulweld/server — Node 24 Kernel', icon: 'server' },
  { value: '@nulweld/orm', label: '@nulweld/orm — Data Mapper ORM', icon: 'database' },
  { value: '@nulweld/router', label: '@nulweld/router — SPA Router', icon: 'globe' },
  { value: '@nulweld/cli', label: '@nulweld/cli — Native TSX/SCSS CLI', icon: 'terminal' },
  { value: '@nulweld/legacy', label: '@nulweld/legacy — Deprecated (disabled)', disabled: true },
];

const SAMPLE_TREE_NODES = [
  {
    id: 'packages',
    label: 'packages/',
    icon: 'folder',
    children: [
      {
        id: 'pkg-core',
        label: 'core/ (@nulweld/web)',
        icon: 'zap',
        children: [
          { id: 'core-signals', label: 'signals.js', icon: 'file' },
          { id: 'core-primitives', label: 'primitives.js', icon: 'file' },
          { id: 'core-reconciler', label: 'reconciler.js', icon: 'file' },
        ],
      },
      {
        id: 'pkg-ui',
        label: 'ui/ (@nulweld/ui — 30 components)',
        icon: 'cube',
        children: [
          { id: 'ui-auto', label: 'components/autocomplete.js', icon: 'file' },
          { id: 'ui-date', label: 'components/datepicker.js', icon: 'file' },
          { id: 'ui-tree', label: 'components/tree.js', icon: 'file' },
        ],
      },
      {
        id: 'pkg-server',
        label: 'server/ (@nulweld/server)',
        icon: 'server',
        children: [
          { id: 'srv-app', label: 'app.js', icon: 'file' },
          { id: 'srv-realtime', label: 'realtime.js', icon: 'file' },
        ],
      },
    ],
  },
  {
    id: 'demo',
    label: 'apps/demo/ (Docs & Showcase)',
    icon: 'folder',
    children: [
      { id: 'demo-app', label: 'app.tsx', icon: 'file-text' },
      { id: 'demo-styles', label: 'styles.scss', icon: 'palette' },
    ],
  },
];

const VIRTUAL_ITEMS = Array.from({ length: 10000 }, (_, i) => ({
  id: i + 1,
  service: ['edge-router', 'auth-guard', 'orm-pool', 'schema-pipe', 'ws-gateway'][i % 5],
  region: ['eu-central', 'us-east', 'ap-south', 'eu-west'][i % 4],
  latencyMs: 4 + ((i * 7) % 38),
}));

const MINI_VIRTUAL_ITEMS = VIRTUAL_ITEMS.slice(0, 500);

const SAMPLE_UPLOAD_FILES = [
  { id: 'f-1', name: 'release-manifest.json', size: 18420, type: 'application/json' },
  { id: 'f-2', name: 'theme-tokens.scss', size: 42910, type: 'text/x-scss' },
];

const TABLE_SAMPLE_ROWS = [
  { id: 'core', pkg: '@nulweld/web', runtime: 'Browser + SSR', deps: 0 },
  { id: 'ui', pkg: '@nulweld/ui', runtime: 'Browser + SSR', deps: 0 },
  { id: 'schema', pkg: '@nulweld/schema', runtime: 'Isomorphic', deps: 0 },
  { id: 'server', pkg: '@nulweld/server', runtime: 'Node 24+', deps: 0 },
  { id: 'orm', pkg: '@nulweld/orm', runtime: 'Node 24+', deps: 0 },
];

// ============================================================================
// Live Compact Mini-Previews for the 30-Component Overview Grid
// ============================================================================

function ComponentMiniPreview({ slug }: { slug: string }) {
  switch (slug) {
    case 'navbar':
      return (
        <RcNavbar color="primary" position="static" class="nw-mini-navbar">
          <RcNavbarBrand as="span">Nulweld</RcNavbarBrand>
          <RcNavbarSpacer />
          <RcNavbarActions>
            <RcBadge status="default" size="sm">v0.1</RcBadge>
          </RcNavbarActions>
        </RcNavbar>
      );
    case 'sidenav':
      return (
        <div class="nw-mini-layout-preview">
          <div class="nw-mini-layout-rail">
            <span class="nw-mini-layout-dot nw-mini-layout-dot--active" />
            <span class="nw-mini-layout-dot" />
            <span class="nw-mini-layout-dot" />
          </div>
          <div class="nw-mini-layout-body">
            <RcBadge status="primary" variant="outline" size="sm">RcLayout</RcBadge>
            <span class="nw-muted">Navbar + Sidenav + Main</span>
          </div>
        </div>
      );
    case 'tabs':
      return (
        <RcTabs
          size="sm"
          tabs={[
            { id: 'a', label: 'TSX', content: <span class="nw-muted">Reactive tab content</span> },
            { id: 'b', label: 'SCSS', content: <span class="nw-muted">Token-pure styles</span> },
          ]}
        />
      );
    case 'accordion':
      return (
        <RcAccordion
          items={[
            { id: 'm1', title: 'Zero-Dep Runtime', content: 'Native ES Modules & Signals.', expanded: false },
          ]}
        />
      );
    case 'menu':
      return (
        <RcMenu
          items={[
            { label: 'Inspect Props', icon: 'code' },
            { label: 'Copy TSX', icon: 'copy' },
          ]}
          trigger={
            <RcButton variant="outline" status="secondary" size="sm">
              <span>Actions</span>
              <RcIcon name="chevron-down" size="14px" />
            </RcButton>
          }
        />
      );
    case 'button':
      return (
        <div class="nw-row">
          <RcButton size="sm" status="primary">Primary</RcButton>
          <RcButton size="sm" variant="outline" status="success">Outline</RcButton>
          <RcButton size="sm" variant="ghost" status="secondary">Ghost</RcButton>
        </div>
      );
    case 'input':
      return <RcInput size="sm" value="nulweld" placeholder="Enter package..." readonly />;
    case 'select':
      return (
        <RcSelect
          size="sm"
          value="fluent"
          options={[
            { value: 'fluent', label: 'Fluent Light' },
            { value: 'dark', label: 'Fluent Dark' },
          ]}
        />
      );
    case 'autocomplete':
      return (
        <RcAutocomplete
          size="sm"
          defaultValue="@nulweld/web"
          options={AUTOCOMPLETE_OPTIONS.slice(0, 4)}
          placeholder="Search packages..."
        />
      );
    case 'datepicker':
      return <RcDatepicker size="sm" defaultValue="2026-07-01" placeholder="Pick a date" />;
    case 'checkbox':
      return (
        <div class="nw-row">
          <RcCheckbox size="sm" checked label="Strict ESM" />
          <RcCheckbox size="sm" indeterminate label="Mixed" />
        </div>
      );
    case 'toggle':
      return (
        <div class="nw-row">
          <RcToggle size="sm" checked label="Signals" />
          <RcToggle size="sm" checked={false} label="SSR" />
        </div>
      );
    case 'radio':
      return (
        <RcRadioGroup
          size="sm"
          name="mini-radio"
          value="sqlite"
          options={[
            { value: 'sqlite', label: 'SQLite' },
            { value: 'pg', label: 'PostgreSQL' },
          ]}
        />
      );
    case 'slider':
      return <RcSlider size="sm" value={68} min={0} max={100} showValue unit="%" aria-label="Slider mini preview" />;
    case 'file-upload':
      return (
        <RcFileUpload
          title="Drop .tsx files"
          browseLabel="Browse"
          hint="Max 5 MB"
        />
      );
    case 'card':
      return (
        <RcCard title="Zero-Dep Card" status="primary" bordered>
          <span class="nw-muted">Fluent elevated surface</span>
        </RcCard>
      );
    case 'table':
      return (
        <RcTable
          columns={[
            { key: 'pkg', label: 'Package' },
            { key: 'deps', label: 'Deps', align: 'right' },
          ]}
          rows={TABLE_SAMPLE_ROWS.slice(0, 2)}
          rowKey="id"
        />
      );
    case 'paginator':
      return <RcPaginator length={40} pageIndex={0} pageSize={10} showFirstLast={false} />;
    case 'tree':
      return (
        <RcTree
          nodes={SAMPLE_TREE_NODES[0].children!.slice(0, 2)}
          defaultExpandedIds={['pkg-core']}
          defaultSelectedIds={['core-signals']}
          ariaLabel="Mini file tree"
        />
      );
    case 'virtual-scroll':
      return (
        <RcVirtualScroll
          items={MINI_VIRTUAL_ITEMS}
          itemHeight={28}
          height={86}
          overscan={2}
          ariaLabel="Mini virtual list"
          renderItem={(item: { id: number; service: string }) => (
            <div class="nw-vrow-mini">
              <span class="nw-mono">#{item.id}</span>
              <span>{item.service}</span>
            </div>
          )}
        />
      );
    case 'infinite-scroll':
      return (
        <RcInfiniteScroll
          hasMore={false}
          loading={false}
          scrollable
          height={84}
          endText="All items loaded"
          onLoadMore={() => {}}
        >
          <div class="nw-vrow-mini"><span>Release #104</span><RcBadge size="sm" status="success">ok</RcBadge></div>
          <div class="nw-vrow-mini"><span>Release #103</span><RcBadge size="sm" status="success">ok</RcBadge></div>
        </RcInfiniteScroll>
      );
    case 'icon':
      return (
        <div class="nw-row">
          <RcIcon name="zap" size="18px" status="primary" />
          <RcIcon name="shield" size="18px" status="success" />
          <RcIcon name="database" size="18px" status="warning" />
          <RcIcon name="calendar" size="18px" status="info" />
          <RcIcon name="terminal" size="18px" />
          <RcIcon name="palette" size="18px" status="danger" />
        </div>
      );
    case 'alert':
      return (
        <RcAlert status="success" title="Audit Passed">
          0 external dependencies.
        </RcAlert>
      );
    case 'badge':
      return (
        <div class="nw-row">
          <RcBadge status="primary">Primary</RcBadge>
          <RcBadge status="success" variant="outline">0 deps</RcBadge>
          <RcBadge status="warning">Node 24</RcBadge>
        </div>
      );
    case 'chip':
      return (
        <div class="nw-row">
          <RcChip status="primary" selected icon="zap">Signals</RcChip>
          <RcChip status="success" closeable>ESM</RcChip>
        </div>
      );
    case 'spinner':
      return (
        <div class="nw-row">
          <RcSpinner size="sm" status="primary" />
          <RcSpinner size="md" status="info" message="Syncing..." />
        </div>
      );
    case 'progress-bar':
      return (
        <div class="nw-stack-sm" style={{ width: '100%' }}>
          <RcProgressBar value={76} status="primary" showValue />
        </div>
      );
    case 'dialog':
      return (
        <div class="nw-row">
          <RcBadge status="primary" variant="outline">Native &lt;dialog&gt;</RcBadge>
          <span class="nw-muted">showModal() top layer</span>
        </div>
      );
    case 'toast':
      return (
        <div class="nw-row">
          <RcBadge status="success" variant="outline">inject(TOAST_TOKEN)</RcBadge>
          <span class="nw-muted">6 viewport positions</span>
        </div>
      );
    case 'tooltip':
      return (
        <RcTooltip text="Accessible keyboard + hover hint" position="top">
          <RcButton size="sm" variant="outline" status="secondary">Hover or Focus</RcButton>
        </RcTooltip>
      );
    default:
      return null;
  }
}

// ============================================================================
// Interactive Detail Workbench for Every One of the 30 Components
// ============================================================================

const FORM_STATUS_SLUGS = new Set(['input', 'select', 'autocomplete', 'datepicker', 'checkbox']);
const VALID_FORM_STATUSES = new Set(['default', 'success', 'warning', 'danger']);

function getInitialWorkbenchDefaults(slug: string) {
  return {
    variant:
      slug === 'alert'
        ? 'subtle'
        : slug === 'progress-bar'
          ? 'linear'
          : slug === 'navbar' || slug === 'accordion'
            ? 'default'
            : 'filled',
    status:
      slug === 'alert'
        ? 'info'
        : FORM_STATUS_SLUGS.has(slug)
          ? 'default'
          : slug === 'toast'
            ? 'success'
            : 'primary',
    textVal: slug === 'input' ? 'nulweld' : '',
    modeVal: slug === 'datepicker' ? 'date' : slug === 'tree' ? 'single' : 'top',
  };
}

@Component()
class ComponentWorkbench extends Component<{ item: ComponentCatalogItem }> {
  private readonly i18n = inject(I18N_TOKEN);
  private readonly toast = inject(TOAST_TOKEN, { optional: true });
  private readonly dialog = inject(DIALOG_TOKEN, { optional: true });

  private readonly variant = signal<string>('filled');
  private readonly status = signal<string>('primary');
  private readonly size = signal<'sm' | 'md' | 'lg'>('md');
  private readonly disabled = signal(false);
  private readonly flagA = signal(false);
  private readonly flagB = signal(true);
  private readonly alertDismissed = signal(false);
  private readonly textVal = signal('');
  private readonly numVal = signal(64);
  private readonly modeVal = signal('top');
  private readonly selectedVal = signal<string>('core');
  private readonly tableSortKey = signal('pkg');
  private readonly tableSortDir = signal<'asc' | 'desc'>('asc');
  private readonly pageIndex = signal(0);
  private readonly pageSize = signal(10);

  // Stateful demos for new components
  private readonly autoQuery = signal('@nulweld/web');
  private readonly dateVal = signal<string | null>('2026-07-15');
  private readonly uploadFiles = signal(SAMPLE_UPLOAD_FILES);
  private readonly treeExpanded = signal<string[]>(['packages', 'pkg-core']);
  private readonly treeSelected = signal<string[]>(['core-signals']);
  private readonly treeChecked = signal<string[]>(['core-signals', 'ui-auto']);
  private readonly virtualRange = signal({ startIndex: 0, endIndex: 12, total: VIRTUAL_ITEMS.length });
  private readonly infItems = signal(
    Array.from({ length: 12 }, (_, i) => ({
      id: i + 1,
      title: `Build #${1040 - i}`,
      status: i % 4 === 0 ? 'canary' : 'production',
    })),
  );
  private readonly infLoading = signal(false);
  private infTimer: ReturnType<typeof setTimeout> | null = null;

  private resetForSlug(slug: string) {
    const next = getInitialWorkbenchDefaults(slug);
    this.variant.value = next.variant;
    this.status.value = next.status;
    this.size.value = 'md';
    this.disabled.value = false;
    this.flagA.value = false;
    this.flagB.value = true;
    this.alertDismissed.value = false;
    this.textVal.value = next.textVal;
    this.numVal.value = 64;
    this.modeVal.value = next.modeVal;
    this.selectedVal.value = 'core';
  }

  onInit() {
    this.resetForSlug(this.props.item.slug);
  }

  onChanges(changes: Record<string, { previousValue: unknown; currentValue: unknown }>) {
    const prevSlug = (changes.item?.previousValue as ComponentCatalogItem | undefined)?.slug;
    const nextSlug = (changes.item?.currentValue as ComponentCatalogItem | undefined)?.slug;
    if (nextSlug && nextSlug !== prevSlug) {
      this.resetForSlug(nextSlug);
    }
  }

  onDestroy() {
    if (this.infTimer !== null) {
      clearTimeout(this.infTimer);
      this.infTimer = null;
    }
  }

  private loadMoreInf = () => {
    if (this.infLoading.peek() || this.infItems.peek().length >= 36) return;
    this.infLoading.value = true;
    if (this.infTimer !== null) clearTimeout(this.infTimer);
    this.infTimer = setTimeout(() => {
      const curr = this.infItems.peek();
      const extra = Array.from({ length: 8 }, (_, idx) => {
        const n = curr.length + idx + 1;
        return {
          id: n,
          title: `Build #${1040 - n + 1}`,
          status: n % 3 === 0 ? 'canary' : 'production',
        };
      });
      this.infItems.value = [...curr, ...extra];
      this.infLoading.value = false;
      this.infTimer = null;
    }, 350);
  };

  render() {
    const { item } = this.props;
    const { t } = this.i18n;
    const {
      toast,
      dialog,
      variant,
      status,
      size,
      disabled,
      flagA,
      flagB,
      alertDismissed,
      textVal,
      numVal,
      modeVal,
      selectedVal,
      tableSortKey,
      tableSortDir,
      pageIndex,
      pageSize,
      autoQuery,
      dateVal,
      uploadFiles,
      treeExpanded,
      treeSelected,
      treeChecked,
      virtualRange,
      infItems,
      infLoading,
      loadMoreInf,
    } = this;

    const formStatus = (VALID_FORM_STATUSES.has(status.value) ? status.value : 'default') as
      | 'default'
      | 'success'
      | 'warning'
      | 'danger';

  let stageNode: any = null;
  let controlsNode: any = null;
  let generatedCode = '';

  const sizeOptions = [
    { value: 'sm', label: 'sm' },
    { value: 'md', label: 'md' },
    { value: 'lg', label: 'lg' },
  ];

  const formStatusOptions = [
    { value: 'default', label: 'default' },
    { value: 'success', label: 'success' },
    { value: 'warning', label: 'warning' },
    { value: 'danger', label: 'danger' },
  ];

  const semanticStatusOptions = [
    { value: 'primary', label: 'primary' },
    { value: 'secondary', label: 'secondary' },
    { value: 'success', label: 'success' },
    { value: 'warning', label: 'warning' },
    { value: 'danger', label: 'danger' },
    { value: 'info', label: 'info' },
  ];

  switch (item.slug) {
    // ── 6 NEW COMPONENTS FIRST (Full Interactive Showcases) ───────────────
    case 'autocomplete': {
      stageNode = (
        <div class="nw-stage-col">
          <RcField label="Select a Nulweld Package" hint={`Current value: ${autoQuery.value || '(empty)'}`}>
            <RcAutocomplete
              value={autoQuery.value}
              options={AUTOCOMPLETE_OPTIONS}
              placeholder="Type @nulweld/..."
              size={size.value}
              status={formStatus}
              loading={flagA.value}
              clearable={flagB.value}
              disabled={disabled.value}
              loadingText="Searching packages..."
              emptyText="No matching @nulweld/* package"
              onInput={(q: string) => {
                autoQuery.value = q;
              }}
              onSelect={(opt: { value: string | number; label: string }) => {
                autoQuery.value = String(opt.value);
                toast?.show({ title: 'Selected', message: opt.label, status: 'info', durationMs: 2000 });
              }}
              onClear={() => {
                autoQuery.value = '';
              }}
            />
          </RcField>
        </div>
      );
      controlsNode = (
        <div class="nw-controls-stack">
          <RcField label="size">
            <RcSelect size="sm" value={size.value} options={sizeOptions} onChange={(v: any) => { size.value = v; }} />
          </RcField>
          <RcField label="status">
            <RcSelect size="sm" value={formStatus} options={formStatusOptions} onChange={(v: string) => { status.value = v; }} />
          </RcField>
          <RcToggle checked={flagA.value} label="loading" onChange={(v: boolean) => { flagA.value = v; }} />
          <RcToggle checked={flagB.value} label="clearable" onChange={(v: boolean) => { flagB.value = v; }} />
          <RcToggle checked={disabled.value} label="disabled" onChange={(v: boolean) => { disabled.value = v; }} />
        </div>
      );
      generatedCode = `<RcAutocomplete
  value={query}
  options={packages}
  placeholder="Type @nulweld/..."
  size="${size.value}"${formStatus !== 'default' ? `\n  status="${formStatus}"` : ''}${flagA.value ? '\n  loading' : ''}${!flagB.value ? '\n  clearable={false}' : ''}${disabled.value ? '\n  disabled' : ''}
  onInput={(q) => { query.value = q; }}
  onSelect={(opt) => console.log(opt.value)}
/>`;
      break;
    }

    case 'datepicker': {
      const dpMode = (modeVal.value === 'datetime' || modeVal.value === 'time' ? modeVal.value : 'date') as
        | 'date'
        | 'datetime'
        | 'time';
      stageNode = (
        <div class="nw-stage-col">
          <RcField label="Release Window" hint={`ISO Output: ${dateVal.value ?? 'null'}`}>
            <RcDatepicker
              value={dateVal.value}
              mode={dpMode}
              size={size.value}
              status={formStatus}
              clearable={flagB.value}
              showToday={!flagA.value}
              disabled={disabled.value}
              placeholder={dpMode === 'time' ? 'HH:mm' : 'YYYY-MM-DD'}
              onChange={(iso: string | null) => {
                dateVal.value = iso;
              }}
            />
          </RcField>
        </div>
      );
      controlsNode = (
        <div class="nw-controls-stack">
          <RcField label="mode">
            <RcSelect
              size="sm"
              value={dpMode}
              options={[
                { value: 'date', label: 'date' },
                { value: 'datetime', label: 'datetime' },
                { value: 'time', label: 'time' },
              ]}
              onChange={(v: string) => {
                modeVal.value = v;
                dateVal.value = v === 'time' ? '14:30' : v === 'datetime' ? '2026-07-15T14:30' : '2026-07-15';
              }}
            />
          </RcField>
          <RcField label="size">
            <RcSelect size="sm" value={size.value} options={sizeOptions} onChange={(v: any) => { size.value = v; }} />
          </RcField>
          <RcField label="status">
            <RcSelect size="sm" value={formStatus} options={formStatusOptions} onChange={(v: string) => { status.value = v; }} />
          </RcField>
          <RcToggle checked={flagB.value} label="clearable" onChange={(v: boolean) => { flagB.value = v; }} />
          <RcToggle checked={disabled.value} label="disabled" onChange={(v: boolean) => { disabled.value = v; }} />
        </div>
      );
      generatedCode = `<RcDatepicker
  value={releaseDate}
  mode="${dpMode}"
  size="${size.value}"${formStatus !== 'default' ? `\n  status="${formStatus}"` : ''}${!flagB.value ? '\n  clearable={false}' : ''}${disabled.value ? '\n  disabled' : ''}
  onChange={(iso, date) => { releaseDate.value = iso; }}
/>`;
      break;
    }

    case 'file-upload': {
      const shownFiles = flagA.value
        ? [
            ...uploadFiles.value,
            { id: 'f-err', name: 'oversized-bundle.zip', size: 12_400_000, error: 'Exceeds 5 MB maxFileSize limit' },
          ]
        : uploadFiles.value;

      stageNode = (
        <div class="nw-stage-col">
          <RcFileUpload
            files={shownFiles}
            accept=".ts,.tsx,.scss,.json"
            multiple={flagB.value}
            maxFileSize={5 * 1024 * 1024}
            disabled={disabled.value}
            error={flagA.value}
            title="Drop source files here or"
            browseLabel="Browse files"
            hint="Accepts .ts, .tsx, .scss, .json · Max 5 MB per file"
            onChange={(nextFiles: any[]) => {
              if (flagA.value && !nextFiles.some((f) => f.id === 'f-err')) {
                flagA.value = false;
              }
              uploadFiles.value = nextFiles.filter((f) => f.id !== 'f-err');
            }}
            onError={(errs: Array<{ file: File; reason: string }>) => {
              toast?.show({
                title: 'Upload Rejected',
                message: errs.map((e) => `${e.file.name}: ${e.reason}`).join(', '),
                status: 'danger',
              });
            }}
          />
          <div class="nw-row">
            <RcButton
              size="sm"
              variant="outline"
              status="secondary"
              onClick={() => {
                const idx = uploadFiles.value.length + 1;
                uploadFiles.value = [
                  ...uploadFiles.value,
                  { id: `sim-${idx}`, name: `component-${idx}.tsx`, size: 3200 * idx, type: 'text/plain' },
                ];
              }}
            >
              + Add Simulated File
            </RcButton>
            <RcButton
              size="sm"
              variant="ghost"
              status="secondary"
              onClick={() => {
                uploadFiles.value = SAMPLE_UPLOAD_FILES;
              }}
            >
              Reset List
            </RcButton>
          </div>
        </div>
      );
      controlsNode = (
        <div class="nw-controls-stack">
          <RcToggle checked={flagB.value} label="multiple" onChange={(v: boolean) => { flagB.value = v; }} />
          <RcToggle checked={flagA.value} label="Simulate error state" onChange={(v: boolean) => { flagA.value = v; }} />
          <RcToggle checked={disabled.value} label="disabled" onChange={(v: boolean) => { disabled.value = v; }} />
        </div>
      );
      generatedCode = `<RcFileUpload
  files={files}
  accept=".ts,.tsx,.scss,.json"
  multiple={${flagB.value}}
  maxFileSize={5 * 1024 * 1024}${flagA.value ? '\n  error' : ''}${disabled.value ? '\n  disabled' : ''}
  onChange={(next) => { files.value = next; }}
/>`;
      break;
    }

    case 'tree': {
      const selMode = (modeVal.value === 'multiple' || modeVal.value === 'none' ? modeVal.value : 'single') as
        | 'single'
        | 'multiple'
        | 'none';
      stageNode = (
        <div class="nw-stage-col">
          <RcTree
            nodes={SAMPLE_TREE_NODES}
            expandedIds={treeExpanded.value}
            selectedIds={treeSelected.value}
            checkedIds={treeChecked.value}
            selectionMode={selMode}
            checkable={flagA.value}
            expandOnClick={flagB.value}
            ariaLabel="Nulweld workspace files"
            onExpandedChange={(ids: string[]) => {
              treeExpanded.value = ids;
            }}
            onSelect={(_node: any, ids: string[]) => {
              treeSelected.value = ids;
            }}
            onCheck={(ids: string[]) => {
              treeChecked.value = ids;
            }}
          />
          <div class="nw-row">
            <RcBadge status="primary" variant="outline" size="sm">
              Selected: {treeSelected.value.join(', ') || 'none'}
            </RcBadge>
            {flagA.value ? (
              <RcBadge status="success" variant="outline" size="sm">
                Checked: {treeChecked.value.length}
              </RcBadge>
            ) : null}
          </div>
        </div>
      );
      controlsNode = (
        <div class="nw-controls-stack">
          <RcField label="selectionMode">
            <RcSelect
              size="sm"
              value={selMode}
              options={[
                { value: 'single', label: 'single' },
                { value: 'multiple', label: 'multiple' },
                { value: 'none', label: 'none' },
              ]}
              onChange={(v: string) => { modeVal.value = v; }}
            />
          </RcField>
          <RcToggle checked={flagA.value} label="checkable" onChange={(v: boolean) => { flagA.value = v; }} />
          <RcToggle checked={flagB.value} label="expandOnClick" onChange={(v: boolean) => { flagB.value = v; }} />
        </div>
      );
      generatedCode = `<RcTree
  nodes={workspaceNodes}
  expandedIds={expandedIds}
  selectionMode="${selMode}"${flagA.value ? '\n  checkable' : ''}${flagB.value ? '\n  expandOnClick' : ''}
  onExpandedChange={(ids) => { expandedIds.value = ids; }}
  onSelect={(node, ids) => { selectedIds.value = ids; }}
/>`;
      break;
    }

    case 'virtual-scroll': {
      const overscan = flagA.value ? 12 : 5;
      stageNode = (
        <div class="nw-stage-col">
          <div class="nw-row-between">
            <RcBadge status="primary" variant="outline" size="sm">
              Window: [{virtualRange.value.startIndex}..{virtualRange.value.endIndex})
            </RcBadge>
            <RcBadge status="success" variant="outline" size="sm">
              {VIRTUAL_ITEMS.length.toLocaleString()} total rows · O(1) DOM
            </RcBadge>
          </div>
          <RcVirtualScroll
            items={VIRTUAL_ITEMS}
            itemHeight={42}
            height={252}
            overscan={overscan}
            itemKey={(row: { id: number }) => row.id}
            ariaLabel="10,000 virtualized telemetry rows"
            onRangeChange={(range: { startIndex: number; endIndex: number; total: number }) => {
              virtualRange.value = range;
            }}
            renderItem={(row: { id: number; service: string; region: string; latencyMs: number }) => (
              <div class="nw-vrow">
                <span class="nw-mono nw-muted">#{String(row.id).padStart(5, '0')}</span>
                <strong>{row.service}</strong>
                <RcBadge size="sm" variant="outline" status="info">{row.region}</RcBadge>
                <span class="nw-mono">{row.latencyMs}ms</span>
              </div>
            )}
          />
        </div>
      );
      controlsNode = (
        <div class="nw-controls-stack">
          <RcToggle checked={flagA.value} label="High overscan (12 vs 5)" onChange={(v: boolean) => { flagA.value = v; }} />
          <p class="nw-muted">Scroll the viewport rapidly — only the visible window plus overscan buffer exists in the DOM.</p>
        </div>
      );
      generatedCode = `<RcVirtualScroll
  items={telemetryRows} // 10,000 items
  itemHeight={42}
  height={252}
  overscan={${overscan}}
  itemKey={(row) => row.id}
  renderItem={(row) => <TelemetryRow row={row} />}
/>`;
      break;
    }

    case 'infinite-scroll': {
      const hasMore = infItems.value.length < 36;
      stageNode = (
        <div class="nw-stage-col">
          <div class="nw-row-between">
            <RcBadge status="primary" variant="outline" size="sm">
              Loaded {infItems.value.length} / 36 builds
            </RcBadge>
            <div class="nw-row">
              <RcButton size="sm" variant="outline" status="primary" disabled={!hasMore || infLoading.value} onClick={loadMoreInf}>
                Load Next Batch
              </RcButton>
              <RcButton
                size="sm"
                variant="ghost"
                status="secondary"
                onClick={() => {
                  infItems.value = infItems.value.slice(0, 12);
                }}
              >
                Reset
              </RcButton>
            </div>
          </div>

          <RcInfiniteScroll
            hasMore={hasMore}
            loading={infLoading.value}
            disabled={disabled.value}
            scrollable
            height={230}
            threshold={80}
            loadingText="Fetching next batch..."
            endText="All 36 release builds loaded."
            onLoadMore={loadMoreInf}
          >
            {infItems.value.map((row) => (
              <div key={row.id} class="nw-vrow">
                <strong>{row.title}</strong>
                <RcBadge size="sm" variant="outline" status={row.status === 'production' ? 'success' : 'warning'}>
                  {row.status}
                </RcBadge>
              </div>
            ))}
          </RcInfiniteScroll>
        </div>
      );
      controlsNode = (
        <div class="nw-controls-stack">
          <RcToggle checked={disabled.value} label="disabled" onChange={(v: boolean) => { disabled.value = v; }} />
          <p class="nw-muted">Scroll to the bottom of the container to fire IntersectionObserver / scroll fallback automatically.</p>
        </div>
      );
      generatedCode = `<RcInfiniteScroll
  hasMore={items.value.length < 36}
  loading={loading}
  scrollable
  height={230}${disabled.value ? '\n  disabled' : ''}
  loadingText="Fetching next batch..."
  endText="All release builds loaded."
  onLoadMore={fetchNextBatch}
>
  {items.value.map((row) => <BuildRow key={row.id} row={row} />)}
</RcInfiniteScroll>`;
      break;
    }

    // ── EXISTING 24 COMPONENTS ─────────────────────────────────────────────
    case 'navbar': {
      const navColor = (variant.value === 'primary' ? 'primary' : 'default') as 'default' | 'primary';
      stageNode = (
        <div class="nw-stage-col">
          <RcNavbar color={navColor} position="static">
            <RcNavbarBrand as="span">
              <RcIcon name="cube" size="18px" />
              <span>Nulweld Console</span>
            </RcNavbarBrand>
            <RcNavbarSpacer />
            <RcNavbarActions>
              <RcButton variant="ghost" size="sm">Docs</RcButton>
              <RcButton variant="ghost" size="sm">API</RcButton>
              <RcBadge status="success" size="sm">0 deps</RcBadge>
            </RcNavbarActions>
          </RcNavbar>
        </div>
      );
      controlsNode = (
        <div class="nw-controls-stack">
          <RcField label="color">
            <RcSelect
              size="sm"
              value={navColor}
              options={[
                { value: 'default', label: 'default' },
                { value: 'primary', label: 'primary' },
              ]}
              onChange={(v: string) => { variant.value = v; }}
            />
          </RcField>
        </div>
      );
      generatedCode = `<RcNavbar color="${navColor}" position="sticky">
  <RcNavbarBrand>Nulweld Console</RcNavbarBrand>
  <RcNavbarSpacer />
  <RcNavbarActions>
    <RcButton variant="ghost" size="sm">Docs</RcButton>
  </RcNavbarActions>
</RcNavbar>`;
      break;
    }

    case 'sidenav': {
      stageNode = (
        <div class="nw-layout-stage-frame">
          <RcLayout
            sidebarOpen={flagB.value}
            navbarColor={flagA.value ? 'primary' : 'default'}
            navbar={
              <div class="nw-row-between" style={{ width: '100%' }}>
                <strong>App Shell Preview</strong>
                <RcButton size="sm" variant="ghost" onClick={() => { flagB.value = !flagB.value; }}>
                  {flagB.value ? 'Collapse Sidenav' : 'Expand Sidenav'}
                </RcButton>
              </div>
            }
            sidebar={
              <div class="nw-stack-sm">
                <span class="rc-nav-link rc-nav-link-active">Dashboard</span>
                <span class="rc-nav-link">Deployments</span>
                <span class="rc-nav-link">Audit Log</span>
              </div>
            }
          >
            <RcCard title="Main Content Slot" bordered>
              <p class="nw-muted">Responsive RcLayout hosting RcNavbar + rc-sidenav + scrollable content.</p>
            </RcCard>
          </RcLayout>
        </div>
      );
      controlsNode = (
        <div class="nw-controls-stack">
          <RcToggle checked={flagB.value} label="sidebarOpen" onChange={(v: boolean) => { flagB.value = v; }} />
          <RcToggle checked={flagA.value} label="Primary navbarColor" onChange={(v: boolean) => { flagA.value = v; }} />
        </div>
      );
      generatedCode = `<RcLayout
  sidebarOpen={${flagB.value}}
  navbarColor="${flagA.value ? 'primary' : 'default'}"
  navbar={<AppNavbar />}
  sidebar={<AppSidebar />}
>
  <RouterView />
</RcLayout>`;
      break;
    }

    case 'tabs': {
      stageNode = (
        <div class="nw-stage-col">
          <RcTabs
            size={size.value}
            tabs={[
              { id: 'overview', label: 'Overview', icon: 'cube', content: <p class="nw-doc-p">Tab 1 rendered with keyboard navigation.</p> },
              { id: 'signals', label: 'Signals', icon: 'zap', content: <p class="nw-doc-p">Tab 2 shares reactive state cleanly.</p> },
              { id: 'disabled', label: 'Disabled', disabled: true, content: 'Disabled' },
            ]}
          />
        </div>
      );
      controlsNode = (
        <div class="nw-controls-stack">
          <RcField label="size">
            <RcSelect size="sm" value={size.value} options={sizeOptions} onChange={(v: any) => { size.value = v; }} />
          </RcField>
        </div>
      );
      generatedCode = `<RcTabs
  size="${size.value}"
  tabs={[
    { id: 'overview', label: 'Overview', icon: 'cube', content: <Overview /> },
    { id: 'signals', label: 'Signals', icon: 'zap', content: <Signals /> },
  ]}
/>`;
      break;
    }

    case 'accordion': {
      const accVar = (variant.value === 'filled' ? 'filled' : 'default') as 'default' | 'filled';
      stageNode = (
        <div class="nw-stage-col">
          <RcAccordion
            multiple={flagA.value}
            variant={accVar}
            items={[
              { id: 'a1', title: 'How does zero-dep TSX work?', content: 'packages/cli/tsx-compiler.mjs lowers JSX + TypeScript decorators and strips types via Node 24.', expanded: true },
              { id: 'a2', title: 'Are Light & Dark themes automatic?', content: 'Yes — all 30 components use verified CSS tokens from @nulweld/styles.' },
              { id: 'a3', title: 'Does SSR work out of the box?', content: 'Every component renders cleanly with app.renderToString() without browser globals.' },
            ]}
          />
        </div>
      );
      controlsNode = (
        <div class="nw-controls-stack">
          <RcField label="variant">
            <RcSelect
              size="sm"
              value={accVar}
              options={[
                { value: 'default', label: 'default' },
                { value: 'filled', label: 'filled' },
              ]}
              onChange={(v: string) => { variant.value = v; }}
            />
          </RcField>
          <RcToggle checked={flagA.value} label="multiple" onChange={(v: boolean) => { flagA.value = v; }} />
        </div>
      );
      generatedCode = `<RcAccordion
  variant="${accVar}"${flagA.value ? '\n  multiple' : ''}
  items={faqItems}
/>`;
      break;
    }

    case 'menu': {
      const align = (flagA.value ? 'end' : 'start') as 'start' | 'end';
      stageNode = (
        <RcMenu
          align={align}
          disabled={disabled.value}
          items={[
            { label: 'View Docs', icon: 'book', onClick: () => toast?.show({ message: 'Clicked View Docs', status: 'info' }) },
            { label: 'Duplicate', icon: 'copy', onClick: () => toast?.show({ message: 'Clicked Duplicate', status: 'success' }) },
            { separator: true },
            { label: 'Delete Item', icon: 'trash', danger: true, onClick: () => toast?.show({ message: 'Danger action clicked', status: 'danger' }) },
          ]}
          trigger={
            <RcButton variant="outline" status="secondary" disabled={disabled.value}>
              <span>Open Action Menu</span>
              <RcIcon name="chevron-down" size="15px" />
            </RcButton>
          }
        />
      );
      controlsNode = (
        <div class="nw-controls-stack">
          <RcToggle checked={flagA.value} label="align='end'" onChange={(v: boolean) => { flagA.value = v; }} />
          <RcToggle checked={disabled.value} label="disabled" onChange={(v: boolean) => { disabled.value = v; }} />
        </div>
      );
      generatedCode = `<RcMenu
  align="${align}"${disabled.value ? '\n  disabled' : ''}
  items={menuItems}
  trigger={<RcButton variant="outline">Open Action Menu</RcButton>}
/>`;
      break;
    }

    case 'button': {
      const btnVar = (variant.value === 'outline' || variant.value === 'ghost' ? variant.value : 'filled') as
        | 'filled'
        | 'outline'
        | 'ghost';
      stageNode = (
        <div class="nw-row">
          <RcButton
            variant={btnVar}
            status={status.value as any}
            size={size.value}
            loading={flagA.value}
            disabled={disabled.value}
            onClick={() => toast?.show({ title: 'Button Clicked', message: `${btnVar} / ${status.value}`, status: 'info', durationMs: 1800 })}
          >
            <RcIcon name="zap" size="15px" />
            <span>Deploy Service</span>
          </RcButton>
        </div>
      );
      controlsNode = (
        <div class="nw-controls-stack">
          <RcField label="variant">
            <RcSelect
              size="sm"
              value={btnVar}
              options={[
                { value: 'filled', label: 'filled' },
                { value: 'outline', label: 'outline' },
                { value: 'ghost', label: 'ghost' },
              ]}
              onChange={(v: string) => { variant.value = v; }}
            />
          </RcField>
          <RcField label="status">
            <RcSelect size="sm" value={status.value} options={semanticStatusOptions} onChange={(v: string) => { status.value = v; }} />
          </RcField>
          <RcField label="size">
            <RcSelect size="sm" value={size.value} options={sizeOptions} onChange={(v: any) => { size.value = v; }} />
          </RcField>
          <RcToggle checked={flagA.value} label="loading" onChange={(v: boolean) => { flagA.value = v; }} />
          <RcToggle checked={disabled.value} label="disabled" onChange={(v: boolean) => { disabled.value = v; }} />
        </div>
      );
      generatedCode = `<RcButton
  variant="${btnVar}"
  status="${status.value}"
  size="${size.value}"${flagA.value ? '\n  loading' : ''}${disabled.value ? '\n  disabled' : ''}
>
  <RcIcon name="zap" size="15px" />
  <span>Deploy Service</span>
</RcButton>`;
      break;
    }

    case 'input': {
      stageNode = (
        <div class="nw-stage-col">
          <RcField
            label="Workspace Slug"
            required
            hint={formStatus === 'default' ? 'Lowercase letters, numbers, and hyphens.' : undefined}
            error={formStatus === 'danger' ? 'Slug must be at least 3 characters.' : undefined}
            successHint={formStatus === 'success' ? 'Slug is available.' : undefined}
            warningHint={formStatus === 'warning' ? 'Consider adding an environment suffix.' : undefined}
          >
            <RcInput
              value={textVal.value}
              size={size.value}
              status={formStatus}
              multiline={flagA.value}
              disabled={disabled.value}
              placeholder="my-zero-dep-app"
              onInput={(ev: Event) => { textVal.value = readVal(ev); }}
            />
          </RcField>
        </div>
      );
      controlsNode = (
        <div class="nw-controls-stack">
          <RcField label="size">
            <RcSelect size="sm" value={size.value} options={sizeOptions} onChange={(v: any) => { size.value = v; }} />
          </RcField>
          <RcField label="status">
            <RcSelect size="sm" value={formStatus} options={formStatusOptions} onChange={(v: string) => { status.value = v; }} />
          </RcField>
          <RcToggle checked={flagA.value} label="multiline (textarea)" onChange={(v: boolean) => { flagA.value = v; }} />
          <RcToggle checked={disabled.value} label="disabled" onChange={(v: boolean) => { disabled.value = v; }} />
        </div>
      );
      generatedCode = `<RcField label="Workspace Slug" required>
  <RcInput
    value={slug}
    size="${size.value}"${formStatus !== 'default' ? `\n    status="${formStatus}"` : ''}${flagA.value ? '\n    multiline' : ''}${disabled.value ? '\n    disabled' : ''}
    placeholder="my-zero-dep-app"
  />
</RcField>`;
      break;
    }

    case 'select': {
      stageNode = (
        <div class="nw-stage-col">
          <RcField label="Database Driver">
            <RcSelect
              value={selectedVal.value}
              size={size.value}
              status={formStatus}
              searchable={flagA.value}
              disabled={disabled.value}
              options={[
                { value: 'core', label: 'Node 24 Built-in SQLite (node:sqlite)' },
                { value: 'pg', label: 'PostgreSQL Wire Driver' },
                { value: 'mysql', label: 'MySQL Protocol Driver' },
              ]}
              onChange={(v: string) => { selectedVal.value = v; }}
            />
          </RcField>
        </div>
      );
      controlsNode = (
        <div class="nw-controls-stack">
          <RcField label="size">
            <RcSelect size="sm" value={size.value} options={sizeOptions} onChange={(v: any) => { size.value = v; }} />
          </RcField>
          <RcField label="status">
            <RcSelect size="sm" value={formStatus} options={formStatusOptions} onChange={(v: string) => { status.value = v; }} />
          </RcField>
          <RcToggle checked={flagA.value} label="searchable" onChange={(v: boolean) => { flagA.value = v; }} />
          <RcToggle checked={disabled.value} label="disabled" onChange={(v: boolean) => { disabled.value = v; }} />
        </div>
      );
      generatedCode = `<RcSelect
  value={driver}
  size="${size.value}"${formStatus !== 'default' ? `\n  status="${formStatus}"` : ''}${flagA.value ? '\n  searchable' : ''}${disabled.value ? '\n  disabled' : ''}
  options={driverOptions}
  onChange={(v) => { driver.value = v; }}
/>`;
      break;
    }

    case 'checkbox': {
      stageNode = (
        <RcCheckbox
          checked={flagB.value}
          indeterminate={flagA.value}
          size={size.value}
          status={formStatus}
          disabled={disabled.value}
          label="Enforce zero external dependencies in CI"
          onChange={(c: boolean) => {
            flagB.value = c;
            flagA.value = false;
          }}
        />
      );
      controlsNode = (
        <div class="nw-controls-stack">
          <RcField label="size">
            <RcSelect size="sm" value={size.value} options={sizeOptions} onChange={(v: any) => { size.value = v; }} />
          </RcField>
          <RcField label="status">
            <RcSelect size="sm" value={formStatus} options={formStatusOptions} onChange={(v: string) => { status.value = v; }} />
          </RcField>
          <RcToggle checked={flagA.value} label="indeterminate" onChange={(v: boolean) => { flagA.value = v; }} />
          <RcToggle checked={disabled.value} label="disabled" onChange={(v: boolean) => { disabled.value = v; }} />
        </div>
      );
      generatedCode = `<RcCheckbox
  checked={${flagB.value}}${flagA.value ? '\n  indeterminate' : ''}
  size="${size.value}"${formStatus !== 'default' ? `\n  status="${formStatus}"` : ''}${disabled.value ? '\n  disabled' : ''}
  label="Enforce zero external dependencies in CI"
/>`;
      break;
    }

    case 'toggle': {
      stageNode = (
        <RcToggle
          checked={flagB.value}
          size={size.value}
          labelPosition={flagA.value ? 'left' : 'right'}
          disabled={disabled.value}
          label={flagB.value ? 'Production strict mode enabled' : 'Production strict mode disabled'}
          onChange={(c: boolean) => { flagB.value = c; }}
        />
      );
      controlsNode = (
        <div class="nw-controls-stack">
          <RcField label="size">
            <RcSelect size="sm" value={size.value} options={sizeOptions} onChange={(v: any) => { size.value = v; }} />
          </RcField>
          <RcToggle checked={flagA.value} label="labelPosition='left'" onChange={(v: boolean) => { flagA.value = v; }} />
          <RcToggle checked={disabled.value} label="disabled" onChange={(v: boolean) => { disabled.value = v; }} />
        </div>
      );
      generatedCode = `<RcToggle
  checked={strictMode}
  size="${size.value}"${flagA.value ? '\n  labelPosition="left"' : ''}${disabled.value ? '\n  disabled' : ''}
  label="Production strict mode"
/>`;
      break;
    }

    case 'radio': {
      const rSize = size.value === 'sm' ? 'sm' : 'md';
      stageNode = (
        <RcRadioGroup
          name="workbench-radio"
          value={selectedVal.value}
          size={rSize}
          disabled={disabled.value}
          options={[
            { value: 'core', label: 'Static Frontend (apps/demo/)' },
            { value: 'fullstack', label: 'Full-Stack API + ORM' },
            { value: 'ssr', label: 'SSR + Hydration', disabled: flagA.value },
          ]}
          onChange={(v: string) => { selectedVal.value = v; }}
        />
      );
      controlsNode = (
        <div class="nw-controls-stack">
          <RcField label="size">
            <RcSelect
              size="sm"
              value={rSize}
              options={[
                { value: 'sm', label: 'sm' },
                { value: 'md', label: 'md' },
              ]}
              onChange={(v: any) => { size.value = v; }}
            />
          </RcField>
          <RcToggle checked={flagA.value} label="Disable 3rd option" onChange={(v: boolean) => { flagA.value = v; }} />
          <RcToggle checked={disabled.value} label="disabled" onChange={(v: boolean) => { disabled.value = v; }} />
        </div>
      );
      generatedCode = `<RcRadioGroup
  name="template"
  value={template}
  size="${rSize}"${disabled.value ? '\n  disabled' : ''}
  options={templateOptions}
  onChange={(v) => { template.value = v; }}
/>`;
      break;
    }

    case 'slider': {
      stageNode = (
        <div class="nw-stage-col">
          <RcSlider
            value={numVal.value}
            min={0}
            max={100}
            step={flagA.value ? 10 : 1}
            size={size.value}
            status={status.value as any}
            showValue={flagB.value}
            showTicks={flagA.value}
            unit="%"
            disabled={disabled.value}
            aria-label="Interactive slider"
            onInput={(v: number) => { numVal.value = v; }}
          />
        </div>
      );
      controlsNode = (
        <div class="nw-controls-stack">
          <RcField label="status">
            <RcSelect
              size="sm"
              value={status.value}
              options={[
                { value: 'primary', label: 'primary' },
                { value: 'success', label: 'success' },
                { value: 'warning', label: 'warning' },
                { value: 'danger', label: 'danger' },
              ]}
              onChange={(v: string) => { status.value = v; }}
            />
          </RcField>
          <RcField label="size">
            <RcSelect size="sm" value={size.value} options={sizeOptions} onChange={(v: any) => { size.value = v; }} />
          </RcField>
          <RcToggle checked={flagB.value} label="showValue" onChange={(v: boolean) => { flagB.value = v; }} />
          <RcToggle checked={flagA.value} label="showTicks (step=10)" onChange={(v: boolean) => { flagA.value = v; }} />
          <RcToggle checked={disabled.value} label="disabled" onChange={(v: boolean) => { disabled.value = v; }} />
        </div>
      );
      generatedCode = `<RcSlider
  value={${numVal.value}}
  min={0}
  max={100}
  step={${flagA.value ? 10 : 1}}
  size="${size.value}"
  status="${status.value}"${flagB.value ? '\n  showValue' : ''}${flagA.value ? '\n  showTicks' : ''}${disabled.value ? '\n  disabled' : ''}
  unit="%"
/>`;
      break;
    }

    case 'card': {
      stageNode = (
        <div class="nw-stage-col">
          <RcCard
            title="Zero-Dep Runtime Status"
            subtitle="Compiled via native TSX & SCSS"
            status={status.value as any}
            bordered={flagB.value}
            shadow={flagA.value}
            headerActions={<RcBadge status="success" size="sm">Healthy</RcBadge>}
            footer={<RcButton size="sm" variant="outline">Inspect</RcButton>}
          >
            <p class="nw-doc-p">Cards adapt automatically to Fluent Light and Dark surface tokens.</p>
          </RcCard>
        </div>
      );
      controlsNode = (
        <div class="nw-controls-stack">
          <RcField label="status">
            <RcSelect
              size="sm"
              value={status.value}
              options={[
                { value: 'primary', label: 'primary' },
                { value: 'success', label: 'success' },
                { value: 'warning', label: 'warning' },
                { value: 'danger', label: 'danger' },
                { value: 'info', label: 'info' },
              ]}
              onChange={(v: string) => { status.value = v; }}
            />
          </RcField>
          <RcToggle checked={flagB.value} label="bordered" onChange={(v: boolean) => { flagB.value = v; }} />
          <RcToggle checked={flagA.value} label="shadow" onChange={(v: boolean) => { flagA.value = v; }} />
        </div>
      );
      generatedCode = `<RcCard
  title="Zero-Dep Runtime Status"
  subtitle="Compiled via native TSX & SCSS"
  status="${status.value}"${flagB.value ? '\n  bordered' : '\n  bordered={false}'}${flagA.value ? '\n  shadow' : ''}
>
  <p>Cards adapt automatically to Fluent Light and Dark surface tokens.</p>
</RcCard>`;
      break;
    }

    case 'table': {
      const sortedRows = [...TABLE_SAMPLE_ROWS].sort((a, b) => {
        const k = tableSortKey.value as keyof typeof a;
        const av = String(a[k]);
        const bv = String(b[k]);
        return tableSortDir.value === 'asc' ? av.localeCompare(bv) : bv.localeCompare(av);
      });
      stageNode = (
        <div class="nw-stage-col">
          <RcTable
            columns={[
              { key: 'pkg', label: 'Package', sortable: true },
              { key: 'runtime', label: 'Runtime Boundary', sortable: true },
              {
                key: 'deps',
                label: 'External Deps',
                align: 'right',
                render: (row: { deps: number }) => <RcBadge status="success" size="sm">{row.deps}</RcBadge>,
              },
            ]}
            rows={sortedRows}
            rowKey="id"
            sortKey={tableSortKey.value}
            sortDir={tableSortDir.value}
            onSort={(k: string, d: 'asc' | 'desc') => {
              tableSortKey.value = k;
              tableSortDir.value = d;
            }}
            onRowClick={(row: { pkg: string }) => {
              toast?.show({ title: 'Row Selected', message: row.pkg, status: 'info', durationMs: 1800 });
            }}
          />
        </div>
      );
      controlsNode = (
        <div class="nw-controls-stack">
          <p class="nw-muted">Click column headers to toggle ascending/descending sort, or click any row.</p>
          <RcBadge status="primary" variant="outline" size="sm">
            Sort: {tableSortKey.value} ({tableSortDir.value})
          </RcBadge>
        </div>
      );
      generatedCode = `<RcTable
  columns={columns}
  rows={rows}
  rowKey="id"
  sortKey="${tableSortKey.value}"
  sortDir="${tableSortDir.value}"
  onSort={(key, dir) => { sortKey.value = key; sortDir.value = dir; }}
/>`;
      break;
    }

    case 'paginator': {
      stageNode = (
        <div class="nw-stage-col">
          <RcPaginator
            length={142}
            pageIndex={pageIndex.value}
            pageSize={pageSize.value}
            pageSizeOptions={[10, 25, 50]}
            showFirstLast={flagB.value}
            onPageChange={(ev) => {
              pageIndex.value = ev.pageIndex;
              pageSize.value = ev.pageSize;
            }}
          />
        </div>
      );
      controlsNode = (
        <div class="nw-controls-stack">
          <RcToggle checked={flagB.value} label="showFirstLast" onChange={(v: boolean) => { flagB.value = v; }} />
          <RcBadge status="info" variant="outline" size="sm">
            Page {pageIndex.value + 1} · {pageSize.value}/page
          </RcBadge>
        </div>
      );
      generatedCode = `<RcPaginator
  length={142}
  pageIndex={${pageIndex.value}}
  pageSize={${pageSize.value}}
  showFirstLast={${flagB.value}}
  onPageChange={({ pageIndex, pageSize }) => updatePage(pageIndex, pageSize)}
/>`;
      break;
    }

    case 'icon': {
      stageNode = (
        <div class="nw-icon-gallery">
          {RC_ICON_NAMES.map((name) => (
            <button
              key={name}
              type="button"
              class="nw-icon-tile"
              onClick={() => {
                toast?.show({ title: 'Icon Name', message: `<RcIcon name="${name}" />`, status: 'info', durationMs: 1800 });
              }}
            >
              <RcIcon name={name} size={size.value} status={status.value as any} />
              <span class="nw-icon-tile-name">{name}</span>
            </button>
          ))}
        </div>
      );
      controlsNode = (
        <div class="nw-controls-stack">
          <RcField label="status">
            <RcSelect
              size="sm"
              value={status.value}
              options={[{ value: 'basic', label: 'basic' }, ...semanticStatusOptions]}
              onChange={(v: string) => { status.value = v; }}
            />
          </RcField>
          <RcField label="size">
            <RcSelect size="sm" value={size.value} options={sizeOptions} onChange={(v: any) => { size.value = v; }} />
          </RcField>
        </div>
      );
      generatedCode = `<RcIcon name="calendar" size="${size.value}" status="${status.value}" />`;
      break;
    }

    case 'alert': {
      const alertVar = (variant.value === 'filled' || variant.value === 'outline' ? variant.value : 'subtle') as
        | 'subtle'
        | 'filled'
        | 'outline';
      const alertStat = (['info', 'success', 'warning', 'danger'].includes(status.value) ? status.value : 'info') as
        | 'info'
        | 'success'
        | 'warning'
        | 'danger';
      stageNode = (
        <div class="nw-stage-col">
          {alertDismissed.value ? (
            <div class="nw-row">
              <span class="nw-muted">Alert dismissed.</span>
              <RcButton
                size="sm"
                variant="outline"
                status="primary"
                onClick={() => {
                  alertDismissed.value = false;
                }}
              >
                Restore Alert
              </RcButton>
            </div>
          ) : (
            <RcAlert
              status={alertStat}
              variant={alertVar}
              title="Zero-Dependency Security Check"
              closable={flagA.value}
              onClose={() => {
                alertDismissed.value = true;
                toast?.show({
                  title: 'Alert Dismissed',
                  message: 'Click Restore Alert to bring it back on stage.',
                  status: 'info',
                  durationMs: 2000,
                });
              }}
            >
              All imports verified against browser Import Maps with zero external packages.
            </RcAlert>
          )}
        </div>
      );
      controlsNode = (
        <div class="nw-controls-stack">
          <RcField label="status">
            <RcSelect
              size="sm"
              value={alertStat}
              options={[
                { value: 'info', label: 'info' },
                { value: 'success', label: 'success' },
                { value: 'warning', label: 'warning' },
                { value: 'danger', label: 'danger' },
              ]}
              onChange={(v: string) => { status.value = v; }}
            />
          </RcField>
          <RcField label="variant">
            <RcSelect
              size="sm"
              value={alertVar}
              options={[
                { value: 'subtle', label: 'subtle' },
                { value: 'filled', label: 'filled' },
                { value: 'outline', label: 'outline' },
              ]}
              onChange={(v: string) => { variant.value = v; }}
            />
          </RcField>
          <RcToggle checked={flagA.value} label="closable" onChange={(v: boolean) => { flagA.value = v; }} />
        </div>
      );
      generatedCode = `<RcAlert status="${alertStat}" variant="${alertVar}" title="Zero-Dependency Security Check"${flagA.value ? ' closable' : ''}>
  All imports verified against browser Import Maps.
</RcAlert>`;
      break;
    }

    case 'badge': {
      const badgeVar = (variant.value === 'outline' ? 'outline' : 'filled') as 'filled' | 'outline';
      const badgeSize = size.value === 'sm' ? 'sm' : 'md';
      stageNode = (
        <div class="nw-row">
          <RcBadge status={status.value as any} variant={badgeVar} size={badgeSize}>
            {status.value}
          </RcBadge>
          <RcBadge status="success" variant={badgeVar} size={badgeSize}>0 deps</RcBadge>
          <RcBadge status="info" variant={badgeVar} size={badgeSize}>Node 24+</RcBadge>
        </div>
      );
      controlsNode = (
        <div class="nw-controls-stack">
          <RcField label="variant">
            <RcSelect
              size="sm"
              value={badgeVar}
              options={[
                { value: 'filled', label: 'filled' },
                { value: 'outline', label: 'outline' },
              ]}
              onChange={(v: string) => { variant.value = v; }}
            />
          </RcField>
          <RcField label="status">
            <RcSelect
              size="sm"
              value={status.value}
              options={[{ value: 'default', label: 'default' }, ...semanticStatusOptions]}
              onChange={(v: string) => { status.value = v; }}
            />
          </RcField>
          <RcField label="size">
            <RcSelect
              size="sm"
              value={badgeSize}
              options={[
                { value: 'sm', label: 'sm' },
                { value: 'md', label: 'md' },
              ]}
              onChange={(v: any) => { size.value = v; }}
            />
          </RcField>
        </div>
      );
      generatedCode = `<RcBadge status="${status.value}" variant="${badgeVar}" size="${badgeSize}">
  ${status.value}
</RcBadge>`;
      break;
    }

    case 'chip': {
      const chipSize = size.value === 'sm' ? 'sm' : 'md';
      stageNode = (
        <div class="nw-row">
          <RcChip
            status={status.value as any}
            size={chipSize}
            selected={flagB.value}
            closeable={flagA.value}
            disabled={disabled.value}
            icon="zap"
            onClick={() => { flagB.value = !flagB.value; }}
            onClose={() => toast?.show({ message: 'Chip close triggered', status: 'info', durationMs: 1500 })}
          >
            Signals Reactive
          </RcChip>
        </div>
      );
      controlsNode = (
        <div class="nw-controls-stack">
          <RcField label="status">
            <RcSelect
              size="sm"
              value={status.value}
              options={[
                { value: 'default', label: 'default' },
                { value: 'primary', label: 'primary' },
                { value: 'success', label: 'success' },
                { value: 'warning', label: 'warning' },
                { value: 'danger', label: 'danger' },
                { value: 'info', label: 'info' },
              ]}
              onChange={(v: string) => { status.value = v; }}
            />
          </RcField>
          <RcToggle checked={flagB.value} label="selected" onChange={(v: boolean) => { flagB.value = v; }} />
          <RcToggle checked={flagA.value} label="closeable" onChange={(v: boolean) => { flagA.value = v; }} />
          <RcToggle checked={disabled.value} label="disabled" onChange={(v: boolean) => { disabled.value = v; }} />
        </div>
      );
      generatedCode = `<RcChip
  status="${status.value}"
  size="${chipSize}"
  icon="zap"${flagB.value ? '\n  selected' : ''}${flagA.value ? '\n  closeable' : ''}${disabled.value ? '\n  disabled' : ''}
>
  Signals Reactive
</RcChip>`;
      break;
    }

    case 'spinner': {
      stageNode = (
        <RcSpinner
          size={size.value}
          status={status.value as any}
          message={flagB.value ? 'Compiling TSX modules...' : undefined}
        />
      );
      controlsNode = (
        <div class="nw-controls-stack">
          <RcField label="status">
            <RcSelect
              size="sm"
              value={status.value}
              options={[
                { value: 'primary', label: 'primary' },
                { value: 'info', label: 'info' },
                { value: 'success', label: 'success' },
                { value: 'warning', label: 'warning' },
                { value: 'danger', label: 'danger' },
                { value: 'basic', label: 'basic' },
              ]}
              onChange={(v: string) => { status.value = v; }}
            />
          </RcField>
          <RcField label="size">
            <RcSelect size="sm" value={size.value} options={sizeOptions} onChange={(v: any) => { size.value = v; }} />
          </RcField>
          <RcToggle checked={flagB.value} label="Show message" onChange={(v: boolean) => { flagB.value = v; }} />
        </div>
      );
      generatedCode = `<RcSpinner size="${size.value}" status="${status.value}"${flagB.value ? ' message="Compiling TSX modules..."' : ''} />`;
      break;
    }

    case 'progress-bar': {
      const pVar = (variant.value === 'circular' ? 'circular' : 'linear') as 'linear' | 'circular';
      stageNode = (
        <div class="nw-stage-col">
          <RcProgressBar
            value={numVal.value}
            variant={pVar}
            status={status.value as any}
            size={size.value}
            showValue={flagB.value}
            indeterminate={flagA.value}
            striped={disabled.value}
          />
          <RcSlider
            value={numVal.value}
            min={0}
            max={100}
            step={1}
            aria-label="Progress percentage"
            onInput={(v: number) => { numVal.value = v; }}
          />
        </div>
      );
      controlsNode = (
        <div class="nw-controls-stack">
          <RcField label="variant">
            <RcSelect
              size="sm"
              value={pVar}
              options={[
                { value: 'linear', label: 'linear' },
                { value: 'circular', label: 'circular' },
              ]}
              onChange={(v: string) => { variant.value = v; }}
            />
          </RcField>
          <RcField label="status">
            <RcSelect
              size="sm"
              value={status.value}
              options={[
                { value: 'primary', label: 'primary' },
                { value: 'info', label: 'info' },
                { value: 'success', label: 'success' },
                { value: 'warning', label: 'warning' },
                { value: 'danger', label: 'danger' },
              ]}
              onChange={(v: string) => { status.value = v; }}
            />
          </RcField>
          <RcToggle checked={flagB.value} label="showValue" onChange={(v: boolean) => { flagB.value = v; }} />
          <RcToggle checked={flagA.value} label="indeterminate" onChange={(v: boolean) => { flagA.value = v; }} />
          <RcToggle checked={disabled.value} label="striped" onChange={(v: boolean) => { disabled.value = v; }} />
        </div>
      );
      generatedCode = `<RcProgressBar
  value={${numVal.value}}
  variant="${pVar}"
  status="${status.value}"${flagB.value ? '\n  showValue' : ''}${flagA.value ? '\n  indeterminate' : ''}${disabled.value ? '\n  striped' : ''}
/>`;
      break;
    }

    case 'dialog': {
      stageNode = (
        <div class="nw-row">
          <RcButton
            status="primary"
            onClick={async () => {
              if (!dialog) return;
              const ok = await dialog.confirm({
                title: 'Deploy Production Build?',
                message: 'This modal runs in the native browser <dialog> top layer with automatic focus trapping.',
                confirmText: 'Deploy',
                cancelText: 'Cancel',
                size: size.value,
              });
              toast?.show({
                title: 'Dialog Result',
                message: ok ? 'User confirmed deployment.' : 'User cancelled.',
                status: ok ? 'success' : 'info',
              });
            }}
          >
            Open Confirm Dialog ({size.value})
          </RcButton>
        </div>
      );
      controlsNode = (
        <div class="nw-controls-stack">
          <RcField label="size">
            <RcSelect size="sm" value={size.value} options={sizeOptions} onChange={(v: any) => { size.value = v; }} />
          </RcField>
        </div>
      );
      generatedCode = `const dialog = inject(DIALOG_TOKEN);
const confirmed = await dialog.confirm({
  title: 'Deploy Production Build?',
  message: 'Runs in the native browser <dialog> top layer.',
  size: '${size.value}',
});`;
      break;
    }

    case 'toast': {
      const tStat = (['info', 'success', 'warning', 'danger'].includes(status.value) ? status.value : 'success') as
        | 'info'
        | 'success'
        | 'warning'
        | 'danger';
      stageNode = (
        <div class="nw-row">
          <RcButton
            status={tStat === 'info' ? 'primary' : tStat}
            onClick={() => {
              toast?.show({
                title: `Toast (${tStat})`,
                message: 'Zero-dependency reactive notification dispatched via inject(TOAST_TOKEN).',
                status: tStat,
                durationMs: 3000,
              });
            }}
          >
            Dispatch {tStat} Toast
          </RcButton>
        </div>
      );
      controlsNode = (
        <div class="nw-controls-stack">
          <RcField label="status">
            <RcSelect
              size="sm"
              value={tStat}
              options={[
                { value: 'success', label: 'success' },
                { value: 'info', label: 'info' },
                { value: 'warning', label: 'warning' },
                { value: 'danger', label: 'danger' },
              ]}
              onChange={(v: string) => { status.value = v; }}
            />
          </RcField>
        </div>
      );
      generatedCode = `const toast = inject(TOAST_TOKEN);
toast.show({
  title: 'Notification',
  message: 'Zero-dependency reactive notification.',
  status: '${tStat}',
  durationMs: 3000,
});`;
      break;
    }

    case 'tooltip': {
      const pos = (['top', 'bottom', 'left', 'right'].includes(modeVal.value) ? modeVal.value : 'top') as
        | 'top'
        | 'bottom'
        | 'left'
        | 'right';
      stageNode = (
        <RcTooltip text={`Tooltip anchored on ${pos}`} position={pos} disabled={disabled.value}>
          <RcButton variant="outline" status="primary">Hover or Focus Me</RcButton>
        </RcTooltip>
      );
      controlsNode = (
        <div class="nw-controls-stack">
          <RcField label="position">
            <RcSelect
              size="sm"
              value={pos}
              options={[
                { value: 'top', label: 'top' },
                { value: 'bottom', label: 'bottom' },
                { value: 'left', label: 'left' },
                { value: 'right', label: 'right' },
              ]}
              onChange={(v: string) => { modeVal.value = v; }}
            />
          </RcField>
          <RcToggle checked={disabled.value} label="disabled" onChange={(v: boolean) => { disabled.value = v; }} />
        </div>
      );
      generatedCode = `<RcTooltip text="Tooltip anchored on ${pos}" position="${pos}"${disabled.value ? ' disabled' : ''}>
  <RcButton variant="outline">Hover or Focus Me</RcButton>
</RcTooltip>`;
      break;
    }
  }

  const propColumns = [
    {
      key: 'prop',
      label: t('COMPONENTS.COL_PROP'),
      render: (r: { prop: string }) => <code class="nw-inline-code">{r.prop}</code>,
    },
    {
      key: 'type',
      label: t('COMPONENTS.COL_TYPE'),
      render: (r: { type: string }) => <span class="nw-mono nw-muted">{r.type}</span>,
    },
    {
      key: 'defaultVal',
      label: t('COMPONENTS.COL_DEFAULT'),
      render: (r: { defaultVal: string }) => <span class="nw-mono">{r.defaultVal}</span>,
    },
    {
      key: 'description',
      label: t('COMPONENTS.COL_DESC'),
    },
  ];

  const idx = COMPONENTS_CATALOG.findIndex((c) => c.slug === item.slug);
  const prevComp = idx > 0 ? COMPONENTS_CATALOG[idx - 1] : null;
  const nextComp = idx >= 0 && idx < COMPONENTS_CATALOG.length - 1 ? COMPONENTS_CATALOG[idx + 1] : null;

  return (
    <div class="nw-comp-detail">
      <div class="nw-docs-breadcrumb">
        <Link to="/components" class="nw-breadcrumb-link">{t('COMPONENTS.BACK_TO_ALL')}</Link>
        <span aria-hidden="true">/</span>
        <span>{item.title}</span>
      </div>

      <header class="nw-docs-header">
        <div class="nw-row">
          <RcBadge status="primary" variant="outline" size="sm">{item.symbol}</RcBadge>
          {item.isNew ? <RcBadge status="success" size="sm">{t('COMPONENTS.NEW_BADGE')}</RcBadge> : null}
          <RcBadge status="default" variant="outline" size="sm">{item.stylesheet}</RcBadge>
        </div>
        <h1 class="nw-docs-title">{item.title}</h1>
        <p class="nw-docs-lead">{item.summary}</p>
        <div class="nw-comp-meta-strip">
          <span>
            <strong>{t('COMPONENTS.HOST_SELECTOR')}:</strong> <code class="nw-inline-code">{item.hostSelector}</code>
          </span>
          <span>
            <strong>{t('COMPONENTS.A11Y_NOTE')}:</strong> {item.a11y}
          </span>
        </div>
      </header>

      {/* Interactive Stage + Controls */}
      <div class="nw-workbench-grid">
        <RcCard title={t('COMPONENTS.INTERACTIVE_STAGE')} bordered shadow class="nw-workbench-stage-card">
          <div class="nw-workbench-stage">{stageNode}</div>
        </RcCard>

        <RcCard title={t('COMPONENTS.CONTROLS_TITLE')} bordered class="nw-workbench-controls-card">
          {controlsNode}
        </RcCard>
      </div>

      {/* Live Generated TSX */}
      <section class="nw-stack-sm">
        <h2 class="nw-doc-h2">{t('COMPONENTS.GENERATED_TSX')}</h2>
        <CodeBlock title={`${item.slug}-demo.tsx`} language="tsx" code={generatedCode} />
      </section>

      {/* Full Props API Table */}
      <section class="nw-stack-sm">
        <h2 class="nw-doc-h2">{t('COMPONENTS.PROPS_API_TITLE')}</h2>
        <RcTable columns={propColumns} rows={item.propsApi} rowKey="prop" />
      </section>

      <nav class="nw-doc-pager" aria-label="Component pagination">
        {prevComp ? (
          <Link to={`/components/${prevComp.slug}`} class="nw-doc-pager-card">
            <span class="nw-doc-pager-dir">← {t('DOCS.PREV_GUIDE')}</span>
            <span class="nw-doc-pager-title">{prevComp.title} ({prevComp.symbol})</span>
          </Link>
        ) : (
          <div />
        )}
        {nextComp ? (
          <Link to={`/components/${nextComp.slug}`} class="nw-doc-pager-card nw-doc-pager-card--next">
            <span class="nw-doc-pager-dir">{t('DOCS.NEXT_GUIDE')} →</span>
            <span class="nw-doc-pager-title">{nextComp.title} ({nextComp.symbol})</span>
          </Link>
        ) : (
          <div />
        )}
      </nav>
    </div>
  );
  }
}

// ============================================================================
// Main Components Page (/components & /components/:name)
// ============================================================================

@Component()
export class ComponentsPage extends Component {
  private readonly router = inject(ROUTER_TOKEN);
  private readonly i18n = inject(I18N_TOKEN);

  @Signal() search: string = '';
  @Signal() category: 'all' | ComponentCategory = 'all';
  @Signal() newOnly: boolean = false;
  @Signal() sidebarFilter: string = '';

  render() {
    const route = this.router.current.value;
    const { t } = this.i18n;

    const activeSlug = route.params?.name;
    const activeComponent = getComponentBySlug(activeSlug);

    if (activeSlug && !activeComponent) {
      return <NotFoundPage />;
    }

    // ── Detail View (/components/:name) ────────────────────────────────────
    if (activeComponent) {
      const sf = this.sidebarFilter.trim().toLowerCase();
      return (
        <div class="nw-container nw-comp-detail-shell">
          <div class="nw-docs-mobile-nav">
            <label class="nw-eyebrow-sm" for="nw-mobile-comp-select">
              {t('COMPONENTS.BACK_TO_ALL')}
            </label>
            <RcSelect
              id="nw-mobile-comp-select"
              size="sm"
              value={activeComponent.slug}
              options={COMPONENTS_CATALOG.map((c) => ({
                value: c.slug,
                label: `${c.title} (${c.symbol})${c.isNew ? ' ★ New' : ''}`,
              }))}
              onChange={(val: string) => {
                this.router.push(`/components/${val}`);
              }}
            />
          </div>

          <div class="nw-comp-detail-grid">
            <aside class="nw-docs-sidebar" aria-label="All 30 components">
              <div class="nw-docs-sidebar-sticky">
                <div class="nw-sidebar-search">
                  <RcInput
                    size="sm"
                    value={this.sidebarFilter}
                    placeholder="Filter 30 components..."
                    aria-label="Filter component sidebar"
                    onInput={(ev: Event) => {
                      this.sidebarFilter = readVal(ev);
                    }}
                  />
                </div>

                {COMPONENT_CATEGORIES.map((cat) => {
                  const items = COMPONENTS_CATALOG.filter((c) => {
                    if (c.category !== cat.id) return false;
                    if (!sf) return true;
                    return c.title.toLowerCase().includes(sf) || c.symbol.toLowerCase().includes(sf) || c.slug.includes(sf);
                  });
                  if (items.length === 0) return null;
                  return (
                    <div key={cat.id} class="nw-sidebar-group">
                      <div class="nw-sidebar-heading">{t(cat.labelKey)}</div>
                      <nav class="nw-sidebar-links">
                        {items.map((comp) => {
                          const isActive = comp.slug === activeComponent.slug;
                          return (
                            <Link
                              key={comp.slug}
                              to={`/components/${comp.slug}`}
                              class={isActive ? 'nw-sidebar-link nw-sidebar-link--active' : 'nw-sidebar-link'}
                              aria-current={isActive ? 'page' : undefined}
                            >
                              <span>{comp.title}</span>
                              {comp.isNew ? (
                                <RcBadge status="success" size="sm">{t('COMPONENTS.NEW_BADGE')}</RcBadge>
                              ) : null}
                            </Link>
                          );
                        })}
                      </nav>
                    </div>
                  );
                })}
              </div>
            </aside>

            <ComponentWorkbench key={activeComponent.slug} item={activeComponent} />
          </div>
        </div>
      );
    }

    // ── Overview Gallery (/components) ─────────────────────────────────────
    const q = this.search.trim().toLowerCase();
    const filtered = COMPONENTS_CATALOG.filter((c) => {
      if (this.category !== 'all' && c.category !== this.category) return false;
      if (this.newOnly && !c.isNew) return false;
      if (q) {
        return (
          c.title.toLowerCase().includes(q) ||
          c.symbol.toLowerCase().includes(q) ||
          c.slug.includes(q) ||
          c.summary.toLowerCase().includes(q)
        );
      }
      return true;
    });

    return (
      <div class="nw-container nw-page">
        <header class="nw-page-header">
          <div class="nw-row">
            <RcBadge status="primary" variant="outline" size="sm">30 / 30 Parity</RcBadge>
            <RcBadge status="success" variant="outline" size="sm">6 New Components</RcBadge>
            <RcBadge status="info" variant="outline" size="sm">775 Fluent Tokens</RcBadge>
          </div>
          <h1 class="nw-page-title">{t('COMPONENTS.TITLE')}</h1>
          <p class="nw-page-subtitle">{t('COMPONENTS.SUBTITLE')}</p>
        </header>

        <div class="nw-comp-toolbar">
          <div class="nw-comp-search-wrap">
            <RcInput
              value={this.search}
              placeholder={t('COMPONENTS.SEARCH_PLACEHOLDER')}
              aria-label={t('COMPONENTS.SEARCH_PLACEHOLDER')}
              onInput={(ev: Event) => {
                this.search = readVal(ev);
              }}
            />
          </div>
          <RcToggle
            checked={this.newOnly}
            label={t('COMPONENTS.NEW_ONLY')}
            onChange={(checked: boolean) => {
              this.newOnly = checked;
            }}
          />
        </div>

        <div class="nw-row-between">
          <div class="nw-filter-pills" role="group" aria-label="Component category filter">
            <button
              type="button"
              class={this.category === 'all' ? 'nw-filter-pill nw-filter-pill--active' : 'nw-filter-pill'}
              aria-pressed={this.category === 'all' ? 'true' : 'false'}
              onClick={() => { this.category = 'all'; }}
            >
              {t('COMPONENTS.ALL_CATEGORIES')}
            </button>
            {COMPONENT_CATEGORIES.map((cat) => (
              <button
                key={cat.id}
                type="button"
                class={this.category === cat.id ? 'nw-filter-pill nw-filter-pill--active' : 'nw-filter-pill'}
                aria-pressed={this.category === cat.id ? 'true' : 'false'}
                onClick={() => { this.category = cat.id; }}
              >
                {t(cat.labelKey)} ({cat.count})
              </button>
            ))}
          </div>

          <span class="nw-muted">
            {t('COMPONENTS.COUNT_SHOWN', { shown: filtered.length, total: COMPONENTS_CATALOG.length })}
          </span>
        </div>

        {filtered.length === 0 ? (
          <div class="nw-empty-state">
            <p class="nw-muted">{t('COMPONENTS.EMPTY_SEARCH')}</p>
            <RcButton
              variant="outline"
              status="primary"
              size="sm"
              onClick={() => {
                this.search = '';
                this.category = 'all';
                this.newOnly = false;
              }}
            >
              {t('COMPONENTS.RESET_FILTERS')}
            </RcButton>
          </div>
        ) : (
          <div class="nw-comp-grid">
            {filtered.map((comp) => (
              <div key={comp.slug} class="nw-comp-card">
                <div class="nw-comp-card-preview">
                  <ComponentMiniPreview slug={comp.slug} />
                </div>
                <div class="nw-comp-card-body">
                  <div class="nw-comp-card-top">
                    <Link to={`/components/${comp.slug}`} class="nw-comp-card-title">
                      {comp.title}
                    </Link>
                    <div class="nw-row">
                      {comp.isNew ? <RcBadge status="success" size="sm">{t('COMPONENTS.NEW_BADGE')}</RcBadge> : null}
                      <code class="nw-inline-code">{comp.symbol.split(' ')[0]}</code>
                    </div>
                  </div>
                  <p class="nw-comp-card-summary">{comp.summary}</p>
                  <div class="nw-comp-card-foot">
                    <span class="nw-mono nw-muted">{comp.hostSelector.split(',')[0]}</span>
                    <Link to={`/components/${comp.slug}`} class="nw-comp-card-link">
                      <span>Workbench</span>
                      <RcIcon name="chevron-right" size="14px" />
                    </Link>
                  </div>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    );
  }
}

export default ComponentsPage;
