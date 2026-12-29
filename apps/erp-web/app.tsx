import {
  Component,
  Computed,
  Signal,
  batch,
  createApp,
  getSsrState,
  inject,
  ssrSignal,
} from '@nulweld/web';
import {
  DIALOG_TOKEN,
  NcAlert,
  NcBadge,
  NcButton,
  NcCard,
  NcField,
  NcIcon,
  NcInput,
  NcLayout,
  NcSelect,
  NcSpinner,
  NcTable,
  NcToggle,
  NcTooltip,
  THEME_TOKEN,
  TOAST_TOKEN,
  nulweldComponents,
} from '@nulweld/components';
import {
  CreateOrderFormSchema,
  api,
  connectOrdersRealtime,
  extractErrorMessage,
  setAuthToken,
  type AuthUser,
  type CustomerSummary,
  type OrderCurrency,
  type OrderDto,
  type OrderRealtimeMessage,
  type RealtimeConnectionHandle,
  getAuthToken,
} from './api.ts';

interface LiveLogItem {
  id: string;
  transport: 'ws' | 'sse';
  type: string;
  detail: string;
  timestamp: string;
}

const TOKEN_STORAGE_KEY = 'nulweld_demo_token';

const ORDER_STATUS_BADGE: Record<string, 'warning' | 'success' | 'info' | 'danger' | 'secondary'> = {
  draft: 'warning',
  confirmed: 'success',
  shipped: 'info',
  cancelled: 'danger',
};

const TIER_BADGE: Record<string, 'primary' | 'info' | 'secondary'> = {
  enterprise: 'primary',
  priority: 'info',
  standard: 'secondary',
};

function formatCustomerVolume(cust: CustomerSummary): string {
  const byCurrency = cust.orderTotalsByCurrency;
  if (byCurrency && typeof byCurrency === 'object') {
    const entries = Object.entries(byCurrency).filter(([, amt]) => Number(amt) > 0);
    if (entries.length > 0) {
      return entries.map(([cur, amt]) => formatMoney(amt, cur)).join(' + ');
    }
  }
  if (cust.orderVolume !== null && cust.orderVolume !== undefined && cust.primaryCurrency) {
    return formatMoney(cust.orderVolume, cust.primaryCurrency);
  }
  return '—';
}

function readStoredToken(): string | null {
  try {
    if (typeof sessionStorage !== 'undefined') {
      const val = sessionStorage.getItem(TOKEN_STORAGE_KEY);
      return val && val.trim() ? val.trim() : null;
    }
  } catch {
    // ignore storage errors
  }
  return null;
}

function writeStoredToken(token: string | null): void {
  try {
    if (typeof sessionStorage !== 'undefined') {
      if (token) sessionStorage.setItem(TOKEN_STORAGE_KEY, token);
      else sessionStorage.removeItem(TOKEN_STORAGE_KEY);
    }
  } catch {
    // ignore storage errors
  }
}

function readInputValue(ev: unknown): string {
  if (typeof ev === 'string') return ev;
  const target = (ev as { target?: { value?: string } } | null)?.target;
  return target?.value ?? '';
}

function hasPerm(user: AuthUser | null, perm: string): boolean {
  return Boolean(user && Array.isArray(user.permissions) && user.permissions.includes(perm));
}

function formatMoney(amount: string | number, currency: string): string {
  const num = Number(amount || 0);
  const symbol = currency === 'USD' ? '$' : '€';
  return `${symbol}${num.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

interface CreateOrderDialogProps {
  customers: CustomerSummary[];
  onClose: () => void;
  onCreated: (order: OrderDto) => void;
}

@Component()
class CreateOrderDialog extends Component<CreateOrderDialogProps> {
  @Signal() orderNumber: string = `ORD-2026-${Math.floor(2000 + Math.random() * 7999)}`;
  @Signal() customerId: string = '';
  @Signal() currency: OrderCurrency = 'EUR';
  @Signal() sku: string = 'IND-MOD-500';
  @Signal() description: string = 'Modular Actuator Assembly';
  @Signal() quantity: string = '2';
  @Signal() unitPrice: string = '650';
  @Signal() notes: string = '';
  @Signal() submitting: boolean = false;
  @Signal() fieldErrors: Record<string, string> = {};
  @Signal() submitError: string = '';

  private mounted: boolean = true;

  onInit() {
    this.mounted = true;
    this.customerId = this.props.customers[0]?.id ?? '';
  }

  onDestroy() {
    this.mounted = false;
  }

  private handleSubmit = async (ev: Event): Promise<void> => {
    if (ev && typeof ev.preventDefault === 'function') ev.preventDefault();
    if (this.submitting) return;
    this.submitError = '';

    const parsed = CreateOrderFormSchema.safeParse({
      orderNumber: this.orderNumber,
      customerId: this.customerId,
      currency: this.currency,
      sku: this.sku,
      description: this.description,
      quantity: this.quantity,
      unitPrice: this.unitPrice,
      notes: this.notes || undefined,
    });

    if (!parsed.ok) {
      const nextErrors: Record<string, string> = {};
      for (const issue of parsed.issues) {
        const key = String(issue.path[0] || 'form');
        if (!nextErrors[key]) nextErrors[key] = issue.message;
      }
      this.fieldErrors = nextErrors;
      return;
    }

    this.fieldErrors = {};
    this.submitting = true;
    try {
      const data = parsed.data;
      const created = await api.orders.create({
        body: {
          orderNumber: data.orderNumber,
          customerId: data.customerId,
          currency: data.currency,
          notes: data.notes || null,
          items: [
            {
              sku: data.sku,
              description: data.description,
              quantity: data.quantity,
              unitPrice: data.unitPrice,
            },
          ],
        },
      });
      if (!this.mounted) return;
      this.props.onCreated(created);
      this.props.onClose();
    } catch (err) {
      if (!this.mounted) return;
      this.submitError = extractErrorMessage(err);
    } finally {
      if (this.mounted) {
        this.submitting = false;
      }
    }
  };

  render() {
    const customerOptions = this.props.customers.map((c) => ({
      value: c.id,
      label: `${c.company} (${c.name})`,
    }));

    const currencyOptions = [
      { value: 'EUR', label: 'EUR (€)' },
      { value: 'USD', label: 'USD ($)' },
    ];

    return (
      <form class="fs-stack" onSubmit={this.handleSubmit} novalidate>
        {this.submitError ? (
          <NcAlert status="danger" title="Could not create order">
            {this.submitError}
          </NcAlert>
        ) : null}

        <div class="fs-form-grid">
          <NcField label="Order Number" forId="fs-order-num" required error={this.fieldErrors.orderNumber || ''}>
            <NcInput
              id="fs-order-num"
              value={this.orderNumber}
              status={this.fieldErrors.orderNumber ? 'danger' : undefined}
              onInput={(e: Event) => {
                this.orderNumber = readInputValue(e);
              }}
            />
          </NcField>

          <NcField label="Currency" forId="fs-order-currency">
            <NcSelect
              id="fs-order-currency"
              value={this.currency}
              options={currencyOptions}
              onChange={(val: string) => {
                this.currency = readInputValue(val) as OrderCurrency;
              }}
            />
          </NcField>
        </div>

        <NcField label="Customer" forId="fs-order-customer" required error={this.fieldErrors.customerId || ''}>
          <NcSelect
            id="fs-order-customer"
            value={this.customerId}
            options={customerOptions}
            onChange={(val: string) => {
              this.customerId = readInputValue(val);
            }}
          />
        </NcField>

        <div class="fs-form-grid">
          <NcField label="Line Item SKU" forId="fs-item-sku" required error={this.fieldErrors.sku || ''}>
            <NcInput
              id="fs-item-sku"
              value={this.sku}
              status={this.fieldErrors.sku ? 'danger' : undefined}
              onInput={(e: Event) => {
                this.sku = readInputValue(e);
              }}
            />
          </NcField>

          <NcField label="Description" forId="fs-item-desc" required error={this.fieldErrors.description || ''}>
            <NcInput
              id="fs-item-desc"
              value={this.description}
              status={this.fieldErrors.description ? 'danger' : undefined}
              onInput={(e: Event) => {
                this.description = readInputValue(e);
              }}
            />
          </NcField>
        </div>

        <div class="fs-form-grid">
          <NcField label="Quantity" forId="fs-item-qty" required error={this.fieldErrors.quantity || ''}>
            <NcInput
              id="fs-item-qty"
              type="number"
              value={this.quantity}
              status={this.fieldErrors.quantity ? 'danger' : undefined}
              onInput={(e: Event) => {
                this.quantity = readInputValue(e);
              }}
            />
          </NcField>

          <NcField label="Unit Price" forId="fs-item-price" required error={this.fieldErrors.unitPrice || ''}>
            <NcInput
              id="fs-item-price"
              type="number"
              value={this.unitPrice}
              status={this.fieldErrors.unitPrice ? 'danger' : undefined}
              onInput={(e: Event) => {
                this.unitPrice = readInputValue(e);
              }}
            />
          </NcField>
        </div>

        <NcField label="Notes" forId="fs-order-notes">
          <NcInput
            id="fs-order-notes"
            value={this.notes}
            placeholder="Optional dispatch instructions"
            onInput={(e: Event) => {
              this.notes = readInputValue(e);
            }}
          />
        </NcField>

        <div class="fs-form-actions">
          <NcButton type="button" variant="ghost" status="secondary" onClick={this.props.onClose}>
            Cancel
          </NcButton>
          <NcButton type="submit" status="primary" disabled={this.submitting} loading={this.submitting}>
            Create Order
          </NcButton>
        </div>
      </form>
    );
  }
}

@Component()
export class FullstackApp extends Component {
  private readonly themeService = inject(THEME_TOKEN);
  private readonly dialog = inject(DIALOG_TOKEN);
  private readonly toast = inject(TOAST_TOKEN);
  private readonly demoMode = ssrSignal<boolean>('demoMode', false);

  @Signal() currentUser: AuthUser | null = null;
  @Signal() authLoading: boolean = false;
  @Signal() loginEmail: string = '';
  @Signal() loginPassword: string = '';
  @Signal() orders: OrderDto[] = [];
  @Signal() customers: CustomerSummary[] = [];
  @Signal() loadingData: boolean = false;
  @Signal() showDeleted: boolean = false;
  @Signal() apiError: string = '';
  @Signal() realtimeStatus: {
    ws: 'connecting' | 'connected' | 'disconnected';
    sse: 'connecting' | 'connected' | 'disconnected';
  } = { ws: 'disconnected', sse: 'disconnected' };
  @Signal() liveEvents: LiveLogItem[] = [];
  @Signal() busyOrderIds: Record<string, boolean> = {};

  private realtimeHandle: RealtimeConnectionHandle | null = null;
  private authReqSeq: number = 0;
  private dataReqSeq: number = 0;
  private refreshTimer: ReturnType<typeof setTimeout> | null = null;
  private refreshInFlight: { authSeq: number; includeDeleted: boolean; promise: Promise<void> } | null = null;
  private pendingRefresh: boolean = false;
  private lastRefreshAt: number = 0;
  private active: boolean = true;

  @Computed()
  get stats() {
    const list = this.orders;
    const active = list.filter((o) => !o.deletedAt);
    const confirmed = active.filter((o) => o.status === 'confirmed').length;
    const drafts = active.filter((o) => o.status === 'draft').length;
    const deleted = list.filter((o) => Boolean(o.deletedAt)).length;
    return {
      total: active.length,
      confirmed,
      drafts,
      deleted,
      customers: this.customers.length,
    };
  }

  private clearScheduledRefresh(): void {
    if (this.refreshTimer !== null) {
      clearTimeout(this.refreshTimer);
      this.refreshTimer = null;
    }
  }

  private resetSessionState(): void {
    this.dataReqSeq += 1;
    this.clearScheduledRefresh();
    this.refreshInFlight = null;
    this.pendingRefresh = false;
    this.disconnectRealtime();
    this.dialog.closeAll();
    batch(() => {
      this.loadingData = false;
      this.showDeleted = false;
      this.orders = [];
      this.customers = [];
      this.liveEvents = [];
      this.busyOrderIds = {};
    });
  }

  private async refreshData(includeDeleted: boolean = this.showDeleted): Promise<void> {
    if (!this.currentUser) return;
    this.clearScheduledRefresh();

    // Coalesce identical concurrent refresh calls for the SAME auth session only
    if (
      this.refreshInFlight &&
      this.refreshInFlight.authSeq === this.authReqSeq &&
      this.refreshInFlight.includeDeleted === includeDeleted
    ) {
      return this.refreshInFlight.promise;
    }

    const seq = ++this.dataReqSeq;
    const authSeq = this.authReqSeq;
    const canReadOrders = hasPerm(this.currentUser, 'orders.read');
    const canReadCustomers = hasPerm(this.currentUser, 'customers.read');
    const canViewDeleted =
      hasPerm(this.currentUser, 'orders.delete') || hasPerm(this.currentUser, 'orders.write');
    const effectiveIncludeDeleted = includeDeleted && canViewDeleted;
    this.loadingData = true;
    this.apiError = '';

    const run = (async () => {
      try {
        const ordersPromise = canReadOrders
          ? api.orders.list({
              query: { page: 1, pageSize: 50, withDeleted: effectiveIncludeDeleted },
            })
          : Promise.resolve({ items: [] as OrderDto[], total: 0, page: 1, pageSize: 50 });
        const customersPromise = canReadCustomers
          ? api.customers.list().catch(() => ({ items: [] as CustomerSummary[], total: 0 }))
          : Promise.resolve({ items: [] as CustomerSummary[], total: 0 });
        const [ordersRes, customersRes] = await Promise.all([ordersPromise, customersPromise]);
        if (seq !== this.dataReqSeq || authSeq !== this.authReqSeq) return;
        this.orders = ordersRes.items;
        this.customers = customersRes.items;
        this.lastRefreshAt = Date.now();
      } catch (err) {
        if (seq !== this.dataReqSeq || authSeq !== this.authReqSeq) return;
        this.apiError = extractErrorMessage(err);
      } finally {
        if (this.refreshInFlight && this.refreshInFlight.promise === run) {
          this.refreshInFlight = null;
        }
        if (seq === this.dataReqSeq && authSeq === this.authReqSeq) {
          this.loadingData = false;
        }
        if (this.pendingRefresh && this.active && this.currentUser && authSeq === this.authReqSeq) {
          this.pendingRefresh = false;
          void this.refreshData(this.showDeleted);
        }
      }
    })();

    this.refreshInFlight = { authSeq, includeDeleted, promise: run };
    return run;
  }

  /**
   * Coalesced refresh triggered by realtime frames & mutations so a local mutation
   * plus its matching WS/SSE echo only issues a single list fetch, while never dropping
   * events that arrive while a fetch is already in flight.
   */
  private scheduleRefresh(_includeDeleted?: boolean): void {
    if (!this.currentUser) return;
    if (this.refreshInFlight && this.refreshInFlight.authSeq === this.authReqSeq) {
      this.pendingRefresh = true;
      return;
    }
    if (Date.now() - this.lastRefreshAt < 150 && this.refreshTimer === null) {
      this.refreshTimer = setTimeout(() => {
        this.refreshTimer = null;
        void this.refreshData(this.showDeleted);
      }, 150);
      return;
    }
    if (this.refreshTimer !== null) return;
    this.refreshTimer = setTimeout(() => {
      this.refreshTimer = null;
      void this.refreshData(this.showDeleted);
    }, 80);
  }

  private disconnectRealtime(): void {
    if (this.realtimeHandle) {
      this.realtimeHandle.close();
      this.realtimeHandle = null;
    }
    this.realtimeStatus = { ws: 'disconnected', sse: 'disconnected' };
  }

  private connectLiveFeeds(token: string): void {
    this.disconnectRealtime();
    const authSeq = this.authReqSeq;
    this.realtimeHandle = connectOrdersRealtime(token, {
      onStatusChange: (next) => {
        if (!this.active || authSeq !== this.authReqSeq) return;
        this.realtimeStatus = next;
      },
      onSessionExpired: () => {
        if (!this.active || authSeq !== this.authReqSeq) return;
        this.signOut();
        this.apiError = 'Your session has expired. Please sign in again.';
      },
      onOrderEvent: (evt: OrderRealtimeMessage, transport) => {
        if (!this.active || authSeq !== this.authReqSeq) return;
        if (evt.type === 'connected' || evt.type === 'pong') return;
        const entry: LiveLogItem = {
          id: `${transport}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
          transport,
          type: evt.type,
          detail: `${evt.orderNumber || evt.orderId || 'order'}${evt.status ? ` → ${evt.status}` : ''}${evt.version ? ` (v${evt.version})` : ''}`,
          timestamp: new Date(evt.timestamp || Date.now()).toLocaleTimeString(),
        };
        this.liveEvents = [entry, ...this.liveEvents].slice(0, 15);
        // Coalesce refresh when WS/SSE delivers a change to avoid duplicate fetches
        if (transport === 'ws' || this.realtimeStatus.ws !== 'connected') {
          this.scheduleRefresh(this.showDeleted);
        }
      },
    });
  }

  private async loginAs(personaKey: 'admin' | 'viewer'): Promise<void> {
    if (!this.demoMode.value) return;
    const seq = ++this.authReqSeq;
    this.authLoading = true;
    this.apiError = '';
    try {
      const res = await api.auth.demoLogin({
        body: { persona: personaKey },
      });
      if (!this.active || seq !== this.authReqSeq) return;
      this.resetSessionState();
      setAuthToken(res.accessToken);
      this.currentUser = res.user;
      writeStoredToken(res.accessToken);
      this.connectLiveFeeds(res.accessToken);
      await this.refreshData(this.showDeleted);
      if (!this.active || seq !== this.authReqSeq) return;
      this.toast.show({
        title: `Signed in as ${res.user.role}`,
        message: `${res.user.fullName} (${res.user.email})`,
        status: 'success',
      });
    } catch (err) {
      if (!this.active || seq !== this.authReqSeq) return;
      this.apiError = extractErrorMessage(err);
      this.toast.show({
        title: 'Authentication failed',
        message: extractErrorMessage(err),
        status: 'danger',
      });
      // Starting this attempt bumped authReqSeq, which discards any refresh that was in flight
      // for the session that is still signed in (and leaves its loading flag set). Reload it.
      if (this.currentUser) {
        const liveToken = getAuthToken();
        if (liveToken) this.connectLiveFeeds(liveToken);
        void this.refreshData(this.showDeleted);
      }
    } finally {
      if (this.active && seq === this.authReqSeq) {
        this.authLoading = false;
      }
    }
  }

  private loginWithCredentials = async (ev: Event): Promise<void> => {
    if (ev && typeof ev.preventDefault === 'function') ev.preventDefault();
    const email = this.loginEmail.trim();
    const password = this.loginPassword;
    if (!email || !password) {
      this.apiError = 'Please enter both email and password.';
      return;
    }
    const seq = ++this.authReqSeq;
    this.authLoading = true;
    this.apiError = '';
    try {
      const res = await api.auth.login({
        body: { email, password },
      });
      if (!this.active || seq !== this.authReqSeq) return;
      this.resetSessionState();
      this.loginPassword = '';
      setAuthToken(res.accessToken);
      this.currentUser = res.user;
      writeStoredToken(res.accessToken);
      this.connectLiveFeeds(res.accessToken);
      await this.refreshData(this.showDeleted);
      if (!this.active || seq !== this.authReqSeq) return;
      this.toast.show({
        title: `Signed in as ${res.user.role}`,
        message: `${res.user.fullName} (${res.user.email})`,
        status: 'success',
      });
    } catch (err) {
      if (!this.active || seq !== this.authReqSeq) return;
      this.apiError = extractErrorMessage(err);
      this.toast.show({
        title: 'Authentication failed',
        message: extractErrorMessage(err),
        status: 'danger',
      });
      // Starting this attempt bumped authReqSeq, which discards any refresh that was in flight
      // for the session that is still signed in (and leaves its loading flag set). Reload it.
      if (this.currentUser) {
        const liveToken = getAuthToken();
        if (liveToken) this.connectLiveFeeds(liveToken);
        void this.refreshData(this.showDeleted);
      }
    } finally {
      if (this.active && seq === this.authReqSeq) {
        this.authLoading = false;
      }
    }
  };

  private setOrderBusy(orderId: string, busy: boolean): void {
    if (busy) {
      this.busyOrderIds = { ...this.busyOrderIds, [orderId]: true };
    } else if (this.busyOrderIds[orderId]) {
      const next = { ...this.busyOrderIds };
      delete next[orderId];
      this.busyOrderIds = next;
    }
  }

  private signOut = (): void => {
    this.authReqSeq += 1;
    this.resetSessionState();
    setAuthToken(null);
    batch(() => {
      this.currentUser = null;
      this.authLoading = false;
    });
    writeStoredToken(null);
  };

  private async handleConfirmOrder(order: OrderDto): Promise<void> {
    if (this.busyOrderIds[order.id]) return;
    const authSeq = this.authReqSeq;
    this.setOrderBusy(order.id, true);
    try {
      const updated = await api.orders.confirm({
        params: { id: order.id },
        body: { version: order.version },
      });
      if (!this.active || authSeq !== this.authReqSeq) return;
      this.toast.show({
        title: 'Order confirmed',
        message: `${updated.orderNumber} is now confirmed (v${updated.version}).`,
        status: 'success',
      });
      this.scheduleRefresh(this.showDeleted);
    } catch (err) {
      if (!this.active || authSeq !== this.authReqSeq) return;
      this.toast.show({
        title: 'Confirm failed',
        message: extractErrorMessage(err),
        status: 'danger',
      });
    } finally {
      if (this.active && authSeq === this.authReqSeq) {
        this.setOrderBusy(order.id, false);
      }
    }
  }

  private async handleSoftDelete(order: OrderDto): Promise<void> {
    if (this.busyOrderIds[order.id]) return;
    const authSeq = this.authReqSeq;
    this.setOrderBusy(order.id, true);
    try {
      await api.orders.remove({ params: { id: order.id } });
      if (!this.active || authSeq !== this.authReqSeq) return;
      this.toast.show({
        title: 'Order moved to trash',
        message: `${order.orderNumber} soft-deleted (can be restored).`,
        status: 'warning',
      });
      this.scheduleRefresh(this.showDeleted);
    } catch (err) {
      if (!this.active || authSeq !== this.authReqSeq) return;
      this.toast.show({
        title: 'Delete denied',
        message: extractErrorMessage(err),
        status: 'danger',
      });
    } finally {
      if (this.active && authSeq === this.authReqSeq) {
        this.setOrderBusy(order.id, false);
      }
    }
  }

  private async handleRestore(order: OrderDto): Promise<void> {
    if (this.busyOrderIds[order.id]) return;
    const authSeq = this.authReqSeq;
    this.setOrderBusy(order.id, true);
    try {
      const restored = await api.orders.restore({ params: { id: order.id } });
      if (!this.active || authSeq !== this.authReqSeq) return;
      this.toast.show({
        title: 'Order restored',
        message: `${restored.orderNumber} is active again.`,
        status: 'success',
      });
      this.scheduleRefresh(this.showDeleted);
    } catch (err) {
      if (!this.active || authSeq !== this.authReqSeq) return;
      this.toast.show({
        title: 'Restore failed',
        message: extractErrorMessage(err),
        status: 'danger',
      });
    } finally {
      if (this.active && authSeq === this.authReqSeq) {
        this.setOrderBusy(order.id, false);
      }
    }
  }

  private openCreateDialog = (): void => {
    const authSeq = this.authReqSeq;
    this.dialog.open({
      title: 'Create New Order',
      size: 'md',
      content: ({ close }: { close: () => void }) => (
        <CreateOrderDialog
          customers={this.customers}
          onClose={close}
          onCreated={(created) => {
            if (!this.active || authSeq !== this.authReqSeq) return;
            this.toast.show({
              title: 'Order created',
              message: `${created.orderNumber} saved via transactional ORM.`,
              status: 'success',
            });
            this.scheduleRefresh(this.showDeleted);
          }}
        />
      ),
    });
  };

  onInit() {
    // Runs synchronously once on initialization (both SSR and browser)
  }

  afterViewInit() {
    this.active = true;
    const bootstrap = async () => {
      const seq = ++this.authReqSeq;
      let isDemo = false;
      try {
        const meta = await api.auth.personas();
        if (!this.active || seq !== this.authReqSeq) return;
        isDemo = Boolean(meta?.demoMode);
        this.demoMode.value = isDemo;
      } catch {
        if (!this.active || seq !== this.authReqSeq) return;
        this.demoMode.value = false;
      }

      // Restore existing sessionStorage token before falling back to dev-only demo auto-login
      const storedToken = readStoredToken();
      if (storedToken) {
        this.authLoading = true;
        setAuthToken(storedToken);
        try {
          const profile = await api.auth.me();
          if (!this.active || seq !== this.authReqSeq) return;
          this.currentUser = profile;
          this.connectLiveFeeds(storedToken);
          await this.refreshData(this.showDeleted);
          if (this.active && seq === this.authReqSeq) {
            this.authLoading = false;
          }
          return;
        } catch {
          // Clear expired/revoked session token
          setAuthToken(null);
          writeStoredToken(null);
          if (this.active && seq === this.authReqSeq) {
            this.authLoading = false;
          }
        }
      }

      // Auto-login ONLY when server explicitly signals non-production demoMode
      if (this.active && seq === this.authReqSeq && isDemo) {
        await this.loginAs('admin');
      }
    };

    void bootstrap();
  }

  onDestroy() {
    this.active = false;
    this.authReqSeq += 1;
    this.dataReqSeq += 1;
    this.refreshInFlight = null;
    this.pendingRefresh = false;
    this.clearScheduledRefresh();
    this.disconnectRealtime();
  }

  render() {
    const { theme, toggleTheme } = this.themeService;
    const isDark = theme.value === 'dark';
    const canWrite = hasPerm(this.currentUser, 'orders.write');
    const canConfirm = hasPerm(this.currentUser, 'orders.confirm');
    const canDelete = hasPerm(this.currentUser, 'orders.delete');
    const stats = this.stats;

    const liveOnline = this.realtimeStatus.ws === 'connected' || this.realtimeStatus.sse === 'connected';
    const liveLabel =
      this.realtimeStatus.ws === 'connected' && this.realtimeStatus.sse === 'connected'
        ? 'WS + SSE Live'
        : this.realtimeStatus.ws === 'connected'
          ? 'WS Live'
          : this.realtimeStatus.sse === 'connected'
            ? 'SSE Live'
            : this.currentUser
              ? 'Connecting…'
              : 'Offline';

    const orderColumns = [
      {
        key: 'orderNumber',
        label: 'Order',
        render: (row: OrderDto) => (
          <div class={row.deletedAt ? 'fs-deleted-row' : ''}>
            <div class="fs-mono"><strong>{row.orderNumber}</strong></div>
            <div class="fs-muted">v{row.version} · {row.items?.length ?? 0} item(s)</div>
          </div>
        ),
      },
      {
        key: 'customer',
        label: 'Customer',
        render: (row: OrderDto) => (
          <div>
            <div>{row.customer?.company || '—'}</div>
            <div class="fs-muted">{row.customer?.name || ''}</div>
          </div>
        ),
      },
      {
        key: 'status',
        label: 'Status',
        render: (row: OrderDto) => (
          <div class="fs-row">
            <NcBadge status={ORDER_STATUS_BADGE[row.status] || 'secondary'} size="sm">
              {row.status.toUpperCase()}
            </NcBadge>
            {row.deletedAt ? (
              <NcBadge status="danger" variant="outline" size="sm">TRASHED</NcBadge>
            ) : null}
          </div>
        ),
      },
      {
        key: 'totalAmount',
        label: 'Total',
        align: 'right' as const,
        render: (row: OrderDto) => <strong>{formatMoney(row.totalAmount, row.currency)}</strong>,
      },
      {
        key: 'actions',
        label: 'Actions',
        align: 'right' as const,
        render: (row: OrderDto) => {
          const isBusy = Boolean(this.busyOrderIds[row.id]);
          return (
            <div class="fs-row" style="justify-content: flex-end;">
              {row.deletedAt ? (
                <NcButton
                  size="sm"
                  variant="outline"
                  status="success"
                  disabled={!canWrite || isBusy}
                  loading={isBusy}
                  onClick={() => this.handleRestore(row)}
                >
                  Restore
                </NcButton>
              ) : (
                <span class="fs-row">
                  {row.status === 'draft' ? (
                    <NcButton
                      size="sm"
                      variant="outline"
                      status="success"
                      disabled={!canConfirm || isBusy}
                      loading={isBusy}
                      onClick={() => this.handleConfirmOrder(row)}
                    >
                      Confirm
                    </NcButton>
                  ) : null}
                  <NcButton
                    size="sm"
                    variant="ghost"
                    status="danger"
                    disabled={!canDelete || isBusy}
                    onClick={() => this.handleSoftDelete(row)}
                  >
                    <NcIcon name="trash" size="14px" />
                    <span>Delete</span>
                  </NcButton>
                </span>
              )}
            </div>
          );
        },
      },
    ];

    const navbar = (
      <div class="fs-navbar">
        <a href="/" class="fs-navbar-brand">
          <span class="fs-navbar-mark" aria-hidden="true">
            <svg width="28" height="28" viewBox="0 0 512 512" fill="none" xmlns="http://www.w3.org/2000/svg">
              <rect width="512" height="512" rx="96" fill="#5BA3E6" />
              <g transform="translate(96 96) scale(7.2727)">
                <path d="M2 8.8L12.2 24V43H2V8.8Z" fill="#FFFFFF" />
                <path d="M2 1H13.8L42 43H30.2L2 1Z" fill="#FFFFFF" />
                <path d="M31.8 1H42V35.2L31.8 20V1Z" fill="#FFFFFF" />
              </g>
            </svg>
          </span>
          <span>Nulweld Full-Stack</span>
          <span class="fs-navbar-sub">Node 24 · ORM · Server · UI</span>
        </a>

        <div class="fs-navbar-actions">
          <span class="fs-live-pill" title="Realtime WebSocket (/ws/orders) and SSE (/api/orders/stream) status">
            <span
              class={
                liveOnline
                  ? 'fs-live-pill-dot fs-live-pill-dot--online'
                  : this.currentUser
                    ? 'fs-live-pill-dot fs-live-pill-dot--connecting'
                    : 'fs-live-pill-dot'
              }
            />
            <span>{liveLabel}</span>
          </span>

          {this.demoMode.value ? (
            <a href="/__devtools" target="_blank" rel="noopener noreferrer" class="fs-ext-link">
              <NcIcon name="code" size="14px" />
              <span>API Explorer</span>
              <NcIcon name="external-link" size="12px" />
            </a>
          ) : null}

          <a href="/admin" target="_blank" rel="noopener noreferrer" class="fs-ext-link">
            <NcIcon name="shield" size="14px" />
            <span>Admin Panel</span>
            <NcIcon name="external-link" size="12px" />
          </a>

          <NcTooltip text={isDark ? 'Switch to Light theme' : 'Switch to Dark theme'} position="bottom">
            <NcButton variant="outline" status="secondary" size="sm" onClick={() => toggleTheme()}>
              <NcIcon name={isDark ? 'sun' : 'moon'} size="15px" />
              <span>{isDark ? 'Light' : 'Dark'}</span>
            </NcButton>
          </NcTooltip>
        </div>
      </div>
    );

    return (
      <NcLayout navbar={navbar}>
        <div class="fs-page">
          <section class="fs-persona-bar" aria-label="Authentication Controls">
            <div class="fs-persona-bar-info">
              <h1 class="fs-persona-bar-title">
                {this.currentUser
                  ? `Signed in: ${this.currentUser.fullName} (${this.currentUser.email})`
                  : this.demoMode.value
                    ? 'Not signed in — select a demo persona or enter credentials'
                    : 'Sign in with your account credentials'}
              </h1>
              <p class="fs-persona-bar-desc">
                {this.currentUser
                  ? `Role: ${this.currentUser.role} · ${this.currentUser.permissions.length} RBAC permissions active`
                  : this.demoMode.value
                    ? 'Switch between Admin (full CRUD + Admin actions) and Viewer (read-only RBAC) to test live security gates.'
                    : 'Authenticate with your email and password to access live orders and customers.'}
              </p>
            </div>

            <div class="fs-persona-bar-controls">
              {this.currentUser ? (
                <NcBadge status={this.currentUser.role === 'ADMIN' ? 'primary' : 'info'}>
                  {this.currentUser.role}
                </NcBadge>
              ) : null}

              {this.demoMode.value ? (
                <span class="fs-row">
                  <NcButton
                    size="sm"
                    variant={this.currentUser?.role === 'ADMIN' ? 'filled' : 'outline'}
                    status="primary"
                    loading={this.authLoading}
                    onClick={() => this.loginAs('admin')}
                  >
                    Login as Admin
                  </NcButton>

                  <NcButton
                    size="sm"
                    variant={this.currentUser?.role === 'VIEWER' ? 'filled' : 'outline'}
                    status="info"
                    loading={this.authLoading}
                    onClick={() => this.loginAs('viewer')}
                  >
                    Login as Viewer
                  </NcButton>
                </span>
              ) : null}

              {this.currentUser ? (
                <NcButton size="sm" variant="ghost" status="secondary" onClick={this.signOut}>
                  Sign Out
                </NcButton>
              ) : null}
            </div>
          </section>

          {!this.currentUser ? (
            <NcCard title="Sign In" subtitle="Authenticate with POST /api/auth/login">
              <form class="fs-row fs-login-form" onSubmit={this.loginWithCredentials}>
                <NcField label="Email" forId="fs-login-email" required>
                  <NcInput
                    id="fs-login-email"
                    type="email"
                    placeholder="Email address"
                    autocomplete="username"
                    value={this.loginEmail}
                    onInput={(e: Event) => {
                      this.loginEmail = readInputValue(e);
                    }}
                  />
                </NcField>
                <NcField label="Password" forId="fs-login-password" required>
                  <NcInput
                    id="fs-login-password"
                    type="password"
                    placeholder="Password"
                    autocomplete="current-password"
                    value={this.loginPassword}
                    onInput={(e: Event) => {
                      this.loginPassword = readInputValue(e);
                    }}
                  />
                </NcField>
                <NcButton type="submit" status="primary" size="sm" loading={this.authLoading}>
                  Sign In
                </NcButton>
              </form>
            </NcCard>
          ) : null}

          {this.apiError ? (
            <NcAlert status="danger" title="API Error">
              {this.apiError}
            </NcAlert>
          ) : null}

          {this.currentUser && this.currentUser.role === 'VIEWER' ? (
            <NcAlert status="info" title="Read-Only Viewer Session">
              Viewer has read access to Orders, Customers, and Admin metadata. Write actions (create, confirm, delete, restore) are guarded by RBAC and return 403 Forbidden.
            </NcAlert>
          ) : null}

          <section class="fs-kpi-grid" aria-label="Summary Metrics">
            <div class="fs-kpi">
              <span class="fs-kpi-label">Active Orders</span>
              <span class="fs-kpi-value">{stats.total}</span>
              <span class="fs-kpi-sub">{stats.deleted} in soft-delete trash</span>
            </div>
            <div class="fs-kpi">
              <span class="fs-kpi-label">Confirmed</span>
              <span class="fs-kpi-value">{stats.confirmed}</span>
              <span class="fs-kpi-sub">Optimistic lock verified</span>
            </div>
            <div class="fs-kpi">
              <span class="fs-kpi-label">Draft Queue</span>
              <span class="fs-kpi-value">{stats.drafts}</span>
              <span class="fs-kpi-sub">Awaiting confirmation</span>
            </div>
            <div class="fs-kpi">
              <span class="fs-kpi-label">Customers</span>
              <span class="fs-kpi-value">{stats.customers}</span>
              <span class="fs-kpi-sub">Linked via ORM N:1 relation</span>
            </div>
          </section>

          <div class="fs-main-grid">
            <NcCard
              title="Live Orders"
              subtitle="Transactional CRUD, optimistic version locking, soft-delete restore, and instant WS/SSE sync"
              headerActions={
                <div class="fs-row">
                  <NcToggle
                    checked={this.showDeleted}
                    disabled={!canWrite && !canDelete}
                    label="Show Deleted"
                    onChange={(checked: boolean) => {
                      this.showDeleted = Boolean(checked);
                      void this.refreshData(Boolean(checked));
                    }}
                  />
                  <NcButton
                    size="sm"
                    variant="outline"
                    status="secondary"
                    disabled={!this.currentUser || this.loadingData}
                    onClick={() => this.refreshData(this.showDeleted)}
                  >
                    <NcIcon name="refresh" size="14px" />
                    <span>Refresh</span>
                  </NcButton>
                  <NcButton
                    size="sm"
                    status="primary"
                    disabled={!canWrite || this.customers.length === 0}
                    onClick={this.openCreateDialog}
                  >
                    <NcIcon name="plus" size="14px" />
                    <span>New Order</span>
                  </NcButton>
                </div>
              }
            >
              {this.loadingData && this.orders.length === 0 ? (
                <div class="fs-row" style="justify-content: center; padding: 2rem;">
                  <NcSpinner size="md" status="primary" />
                </div>
              ) : (
                <NcTable
                  columns={orderColumns}
                  rows={this.orders}
                  rowKey="id"
                  emptyText={this.currentUser ? 'No orders found.' : 'Sign in above to load live orders.'}
                />
              )}
            </NcCard>

            <div class="fs-stack">
              <NcCard title="Customers" subtitle="Directory with live order volume">
                <div class="fs-customer-list">
                  {this.customers.length === 0 ? (
                    <div class="fs-muted">
                      {this.currentUser ? 'No customers found.' : 'Sign in to view customers.'}
                    </div>
                  ) : (
                    this.customers.map((cust) => (
                      <div key={cust.id} class="fs-customer-item">
                        <div class="fs-customer-item-meta">
                          <div class="fs-customer-item-company">{cust.company}</div>
                          <div class="fs-customer-item-contact">
                            {cust.name} · {cust.email}
                          </div>
                        </div>
                        <div class="fs-customer-item-stats">
                          <NcBadge status={TIER_BADGE[cust.tier] || 'secondary'} size="sm">
                            {cust.tier}
                          </NcBadge>
                          {typeof cust.orderCount === 'number' ? (
                            <span class="fs-muted">
                              {cust.orderCount} order(s) · {formatCustomerVolume(cust)}
                            </span>
                          ) : null}
                        </div>
                      </div>
                    ))
                  )}
                </div>
              </NcCard>

              <NcCard title="Live Event Stream" subtitle="Real-time events pushed via /ws/orders & /api/orders/stream">
                {this.liveEvents.length === 0 ? (
                  <div class="fs-muted">
                    Create, confirm, delete, or restore an order to see live push frames arrive here.
                  </div>
                ) : (
                  <ul class="fs-event-list">
                    {this.liveEvents.map((item) => (
                      <li key={item.id} class="fs-event-item">
                        <div class="fs-row">
                          <NcBadge status={item.transport === 'ws' ? 'primary' : 'info'} size="sm">
                            {item.transport.toUpperCase()}
                          </NcBadge>
                          <span class="fs-mono">{item.type}</span>
                          <span>{item.detail}</span>
                        </div>
                        <span class="fs-muted">{item.timestamp}</span>
                      </li>
                    ))}
                  </ul>
                )}
              </NcCard>
            </div>
          </div>
        </div>
      </NcLayout>
    );
  }
}

if (typeof document !== 'undefined') {
  const ui = nulweldComponents({
    theme: 'default',
    stylesHref: '/packages/styles/nulweld-styles.css',
  });

  const app = createApp(FullstackApp);
  app.use(ui);

  const mountEl = document.getElementById('app');
  if (mountEl) {
    app.mount(mountEl, { hydrate: Boolean(getSsrState(undefined)) });
  }
}
