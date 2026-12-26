import {
  afterViewInit,
  createApp,
  getSsrState,
  h,
  onDestroy,
  onInit,
  useComputed,
  useRef,
  useSignal,
  useSsrState,
} from '@nulweld/web';
import {
  RcAlert,
  RcBadge,
  RcButton,
  RcCard,
  RcField,
  RcIcon,
  RcInput,
  RcLayout,
  RcSelect,
  RcSpinner,
  RcTable,
  RcToggle,
  RcTooltip,
  nulweldUI,
  useDialog,
  useTheme,
  useToast,
} from '@nulweld/ui';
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

function CreateOrderDialog({ customers, onClose, onCreated }: CreateOrderDialogProps) {
  const orderNumber = useSignal<string>(`ORD-2026-${Math.floor(2000 + Math.random() * 7999)}`);
  const customerId = useSignal<string>(customers[0]?.id ?? '');
  const currency = useSignal<OrderCurrency>('EUR');
  const sku = useSignal<string>('IND-MOD-500');
  const description = useSignal<string>('Modular Actuator Assembly');
  const quantity = useSignal<string>('2');
  const unitPrice = useSignal<string>('650');
  const notes = useSignal<string>('');
  const submitting = useSignal<boolean>(false);
  const fieldErrors = useSignal<Record<string, string>>({});
  const submitError = useSignal<string>('');

  const customerOptions = customers.map((c) => ({
    value: c.id,
    label: `${c.company} (${c.name})`,
  }));

  const currencyOptions = [
    { value: 'EUR', label: 'EUR (€)' },
    { value: 'USD', label: 'USD ($)' },
  ];

  async function handleSubmit(ev: Event): Promise<void> {
    if (ev && typeof ev.preventDefault === 'function') ev.preventDefault();
    submitError.value = '';

    const parsed = CreateOrderFormSchema.safeParse({
      orderNumber: orderNumber.value,
      customerId: customerId.value,
      currency: currency.value,
      sku: sku.value,
      description: description.value,
      quantity: quantity.value,
      unitPrice: unitPrice.value,
      notes: notes.value || undefined,
    });

    if (!parsed.ok) {
      const nextErrors: Record<string, string> = {};
      for (const issue of parsed.issues) {
        const key = String(issue.path[0] || 'form');
        if (!nextErrors[key]) nextErrors[key] = issue.message;
      }
      fieldErrors.value = nextErrors;
      return;
    }

    fieldErrors.value = {};
    submitting.value = true;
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
      onCreated(created);
      onClose();
    } catch (err) {
      submitError.value = extractErrorMessage(err);
    } finally {
      submitting.value = false;
    }
  }

  return (
    <form class="fs-stack" onSubmit={handleSubmit} novalidate>
      {submitError.value ? (
        <RcAlert status="danger" title="Could not create order">
          {submitError.value}
        </RcAlert>
      ) : null}

      <div class="fs-form-grid">
        <RcField label="Order Number" forId="fs-order-num" required error={fieldErrors.value.orderNumber || ''}>
          <RcInput
            id="fs-order-num"
            value={orderNumber.value}
            status={fieldErrors.value.orderNumber ? 'danger' : undefined}
            onInput={(e: Event) => {
              orderNumber.value = readInputValue(e);
            }}
          />
        </RcField>

        <RcField label="Currency" forId="fs-order-currency">
          <RcSelect
            id="fs-order-currency"
            value={currency.value}
            options={currencyOptions}
            onChange={(val: string) => {
              currency.value = readInputValue(val) as OrderCurrency;
            }}
          />
        </RcField>
      </div>

      <RcField label="Customer" forId="fs-order-customer" required error={fieldErrors.value.customerId || ''}>
        <RcSelect
          id="fs-order-customer"
          value={customerId.value}
          options={customerOptions}
          onChange={(val: string) => {
            customerId.value = readInputValue(val);
          }}
        />
      </RcField>

      <div class="fs-form-grid">
        <RcField label="Line Item SKU" forId="fs-item-sku" required error={fieldErrors.value.sku || ''}>
          <RcInput
            id="fs-item-sku"
            value={sku.value}
            status={fieldErrors.value.sku ? 'danger' : undefined}
            onInput={(e: Event) => {
              sku.value = readInputValue(e);
            }}
          />
        </RcField>

        <RcField label="Description" forId="fs-item-desc" required error={fieldErrors.value.description || ''}>
          <RcInput
            id="fs-item-desc"
            value={description.value}
            status={fieldErrors.value.description ? 'danger' : undefined}
            onInput={(e: Event) => {
              description.value = readInputValue(e);
            }}
          />
        </RcField>
      </div>

      <div class="fs-form-grid">
        <RcField label="Quantity" forId="fs-item-qty" required error={fieldErrors.value.quantity || ''}>
          <RcInput
            id="fs-item-qty"
            type="number"
            value={quantity.value}
            status={fieldErrors.value.quantity ? 'danger' : undefined}
            onInput={(e: Event) => {
              quantity.value = readInputValue(e);
            }}
          />
        </RcField>

        <RcField label="Unit Price" forId="fs-item-price" required error={fieldErrors.value.unitPrice || ''}>
          <RcInput
            id="fs-item-price"
            type="number"
            value={unitPrice.value}
            status={fieldErrors.value.unitPrice ? 'danger' : undefined}
            onInput={(e: Event) => {
              unitPrice.value = readInputValue(e);
            }}
          />
        </RcField>
      </div>

      <RcField label="Notes" forId="fs-order-notes">
        <RcInput
          id="fs-order-notes"
          value={notes.value}
          placeholder="Optional dispatch instructions"
          onInput={(e: Event) => {
            notes.value = readInputValue(e);
          }}
        />
      </RcField>

      <div class="fs-form-actions">
        <RcButton type="button" variant="ghost" status="secondary" onClick={onClose}>
          Cancel
        </RcButton>
        <RcButton type="submit" status="primary" loading={submitting.value}>
          Create Order
        </RcButton>
      </div>
    </form>
  );
}

export function FullstackApp() {
  const { theme, toggleTheme } = useTheme();
  const dialog = useDialog();
  const toast = useToast();

  const currentUser = useSignal<AuthUser | null>(null);
  const authLoading = useSignal<boolean>(false);
  const demoMode = useSsrState<boolean>('demoMode', false);
  const loginEmail = useSignal<string>('');
  const loginPassword = useSignal<string>('');
  const orders = useSignal<OrderDto[]>([]);
  const customers = useSignal<CustomerSummary[]>([]);
  const loadingData = useSignal<boolean>(false);
  const showDeleted = useSignal<boolean>(false);
  const apiError = useSignal<string>('');
  const realtimeStatus = useSignal<{
    ws: 'connecting' | 'connected' | 'disconnected';
    sse: 'connecting' | 'connected' | 'disconnected';
  }>({ ws: 'disconnected', sse: 'disconnected' });
  const liveEvents = useSignal<LiveLogItem[]>([]);

  const realtimeHandleRef = useRef<RealtimeConnectionHandle | null>(null);
  const authReqSeqRef = useRef<number>(0);
  const dataReqSeqRef = useRef<number>(0);
  const refreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const refreshInFlightRef = useRef<{ includeDeleted: boolean; promise: Promise<void> } | null>(null);
  const lastRefreshAtRef = useRef<number>(0);

  const isDark = theme.value === 'dark';
  const canWrite = hasPerm(currentUser.value, 'orders.write');
  const canConfirm = hasPerm(currentUser.value, 'orders.confirm');
  const canDelete = hasPerm(currentUser.value, 'orders.delete');

  const stats = useComputed(() => {
    const list = orders.value;
    const active = list.filter((o) => !o.deletedAt);
    const confirmed = active.filter((o) => o.status === 'confirmed').length;
    const drafts = active.filter((o) => o.status === 'draft').length;
    const deleted = list.filter((o) => Boolean(o.deletedAt)).length;
    return {
      total: active.length,
      confirmed,
      drafts,
      deleted,
      customers: customers.value.length,
    };
  });

  function clearScheduledRefresh(): void {
    if (refreshTimerRef.current !== null) {
      clearTimeout(refreshTimerRef.current);
      refreshTimerRef.current = null;
    }
  }

  async function refreshData(includeDeleted: boolean = showDeleted.value): Promise<void> {
    if (!currentUser.value) return;
    clearScheduledRefresh();

    // Coalesce identical concurrent refresh calls to prevent redundant double fetches
    if (refreshInFlightRef.current && refreshInFlightRef.current.includeDeleted === includeDeleted) {
      return refreshInFlightRef.current.promise;
    }

    const seq = ++dataReqSeqRef.current;
    const authSeq = authReqSeqRef.current;
    loadingData.value = true;
    apiError.value = '';

    const run = (async () => {
      try {
        const [ordersRes, customersRes] = await Promise.all([
          api.orders.list({ query: { page: 1, pageSize: 50, withDeleted: includeDeleted } }),
          api.customers.list(),
        ]);
        if (seq !== dataReqSeqRef.current || authSeq !== authReqSeqRef.current) return;
        orders.value = ordersRes.items;
        customers.value = customersRes.items;
        lastRefreshAtRef.current = Date.now();
      } catch (err) {
        if (seq !== dataReqSeqRef.current || authSeq !== authReqSeqRef.current) return;
        apiError.value = extractErrorMessage(err);
      } finally {
        if (refreshInFlightRef.current && refreshInFlightRef.current.promise === run) {
          refreshInFlightRef.current = null;
        }
        if (seq === dataReqSeqRef.current && authSeq === authReqSeqRef.current) {
          loadingData.value = false;
        }
      }
    })();

    refreshInFlightRef.current = { includeDeleted, promise: run };
    return run;
  }

  /**
   * Coalesced refresh triggered by realtime frames & mutations so a local mutation
   * plus its matching WS/SSE echo only issues a single list fetch.
   */
  function scheduleRefresh(includeDeleted: boolean = showDeleted.value): void {
    if (!currentUser.value) return;
    if (refreshInFlightRef.current && refreshInFlightRef.current.includeDeleted === includeDeleted) {
      return;
    }
    if (Date.now() - lastRefreshAtRef.current < 150 && refreshTimerRef.current === null) {
      refreshTimerRef.current = setTimeout(() => {
        refreshTimerRef.current = null;
        void refreshData(showDeleted.value);
      }, 150);
      return;
    }
    if (refreshTimerRef.current !== null) return;
    refreshTimerRef.current = setTimeout(() => {
      refreshTimerRef.current = null;
      void refreshData(includeDeleted);
    }, 80);
  }

  function disconnectRealtime(): void {
    if (realtimeHandleRef.current) {
      realtimeHandleRef.current.close();
      realtimeHandleRef.current = null;
    }
    realtimeStatus.value = { ws: 'disconnected', sse: 'disconnected' };
  }

  function connectLiveFeeds(token: string): void {
    disconnectRealtime();
    realtimeHandleRef.current = connectOrdersRealtime(token, {
      onStatusChange: (next) => {
        realtimeStatus.value = next;
      },
      onOrderEvent: (evt: OrderRealtimeMessage, transport) => {
        if (evt.type === 'connected' || evt.type === 'pong') return;
        const entry: LiveLogItem = {
          id: `${transport}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
          transport,
          type: evt.type,
          detail: `${evt.orderNumber || evt.orderId || 'order'}${evt.status ? ` → ${evt.status}` : ''}${evt.version ? ` (v${evt.version})` : ''}`,
          timestamp: new Date(evt.timestamp || Date.now()).toLocaleTimeString(),
        };
        liveEvents.value = [entry, ...liveEvents.value].slice(0, 15);
        // Coalesce refresh when WS/SSE delivers a change to avoid duplicate fetches
        if (transport === 'ws' || realtimeStatus.value.ws !== 'connected') {
          scheduleRefresh(showDeleted.value);
        }
      },
    });
  }

  async function loginAs(personaKey: 'admin' | 'viewer'): Promise<void> {
    if (!demoMode.value) return;
    const seq = ++authReqSeqRef.current;
    authLoading.value = true;
    apiError.value = '';
    try {
      const res = await api.auth.demoLogin({
        body: { persona: personaKey },
      });
      if (seq !== authReqSeqRef.current) return;
      setAuthToken(res.accessToken);
      currentUser.value = res.user;
      writeStoredToken(res.accessToken);
      connectLiveFeeds(res.accessToken);
      await refreshData(showDeleted.value);
      if (seq !== authReqSeqRef.current) return;
      toast.show({
        title: `Signed in as ${res.user.role}`,
        message: `${res.user.fullName} (${res.user.email})`,
        status: 'success',
      });
    } catch (err) {
      if (seq !== authReqSeqRef.current) return;
      apiError.value = extractErrorMessage(err);
      toast.show({
        title: 'Authentication failed',
        message: extractErrorMessage(err),
        status: 'danger',
      });
    } finally {
      if (seq === authReqSeqRef.current) {
        authLoading.value = false;
      }
    }
  }

  async function loginWithCredentials(ev: Event): Promise<void> {
    if (ev && typeof ev.preventDefault === 'function') ev.preventDefault();
    const email = loginEmail.value.trim();
    const password = loginPassword.value;
    if (!email || !password) {
      apiError.value = 'Please enter both email and password.';
      return;
    }
    const seq = ++authReqSeqRef.current;
    authLoading.value = true;
    apiError.value = '';
    try {
      const res = await api.auth.login({
        body: { email, password },
      });
      if (seq !== authReqSeqRef.current) return;
      loginPassword.value = '';
      setAuthToken(res.accessToken);
      currentUser.value = res.user;
      writeStoredToken(res.accessToken);
      connectLiveFeeds(res.accessToken);
      await refreshData(showDeleted.value);
      if (seq !== authReqSeqRef.current) return;
      toast.show({
        title: `Signed in as ${res.user.role}`,
        message: `${res.user.fullName} (${res.user.email})`,
        status: 'success',
      });
    } catch (err) {
      if (seq !== authReqSeqRef.current) return;
      apiError.value = extractErrorMessage(err);
      toast.show({
        title: 'Authentication failed',
        message: extractErrorMessage(err),
        status: 'danger',
      });
    } finally {
      if (seq === authReqSeqRef.current) {
        authLoading.value = false;
      }
    }
  }

  function signOut(): void {
    authReqSeqRef.current += 1;
    dataReqSeqRef.current += 1;
    clearScheduledRefresh();
    refreshInFlightRef.current = null;
    disconnectRealtime();
    setAuthToken(null);
    currentUser.value = null;
    authLoading.value = false;
    loadingData.value = false;
    orders.value = [];
    customers.value = [];
    liveEvents.value = [];
    writeStoredToken(null);
  }

  async function handleConfirmOrder(order: OrderDto): Promise<void> {
    try {
      const updated = await api.orders.confirm({
        params: { id: order.id },
        body: { version: order.version },
      });
      toast.show({
        title: 'Order confirmed',
        message: `${updated.orderNumber} is now confirmed (v${updated.version}).`,
        status: 'success',
      });
      scheduleRefresh(showDeleted.value);
    } catch (err) {
      toast.show({
        title: 'Confirm failed',
        message: extractErrorMessage(err),
        status: 'danger',
      });
    }
  }

  async function handleSoftDelete(order: OrderDto): Promise<void> {
    try {
      await api.orders.remove({ params: { id: order.id } });
      toast.show({
        title: 'Order moved to trash',
        message: `${order.orderNumber} soft-deleted (can be restored).`,
        status: 'warning',
      });
      scheduleRefresh(showDeleted.value);
    } catch (err) {
      toast.show({
        title: 'Delete denied',
        message: extractErrorMessage(err),
        status: 'danger',
      });
    }
  }

  async function handleRestore(order: OrderDto): Promise<void> {
    try {
      const restored = await api.orders.restore({ params: { id: order.id } });
      toast.show({
        title: 'Order restored',
        message: `${restored.orderNumber} is active again.`,
        status: 'success',
      });
      scheduleRefresh(showDeleted.value);
    } catch (err) {
      toast.show({
        title: 'Restore failed',
        message: extractErrorMessage(err),
        status: 'danger',
      });
    }
  }

  function openCreateDialog(): void {
    dialog.open({
      title: 'Create New Order',
      size: 'md',
      content: ({ close }: { close: () => void }) => (
        <CreateOrderDialog
          customers={customers.value}
          onClose={close}
          onCreated={(created) => {
            toast.show({
              title: 'Order created',
              message: `${created.orderNumber} saved via transactional ORM.`,
              status: 'success',
            });
            scheduleRefresh(showDeleted.value);
          }}
        />
      ),
    });
  }

  const activeRef = useRef(true);

  onInit(() => {
    // Runs synchronously once on initialization (both SSR and browser)
  });

  afterViewInit(() => {
    activeRef.current = true;
    const bootstrap = async () => {
      const seq = ++authReqSeqRef.current;
      let isDemo = false;
      try {
        const meta = await api.auth.personas();
        if (!activeRef.current || seq !== authReqSeqRef.current) return;
        isDemo = Boolean(meta?.demoMode);
        demoMode.value = isDemo;
      } catch {
        if (!activeRef.current || seq !== authReqSeqRef.current) return;
        demoMode.value = false;
      }

      // Restore existing sessionStorage token before falling back to dev-only demo auto-login
      const storedToken = readStoredToken();
      if (storedToken) {
        authLoading.value = true;
        setAuthToken(storedToken);
        try {
          const profile = await api.auth.me();
          if (!activeRef.current || seq !== authReqSeqRef.current) return;
          currentUser.value = profile;
          connectLiveFeeds(storedToken);
          await refreshData(showDeleted.value);
          if (activeRef.current && seq === authReqSeqRef.current) {
            authLoading.value = false;
          }
          return;
        } catch {
          // Clear expired/revoked session token
          setAuthToken(null);
          writeStoredToken(null);
          if (activeRef.current && seq === authReqSeqRef.current) {
            authLoading.value = false;
          }
        }
      }

      // Auto-login ONLY when server explicitly signals non-production demoMode
      if (activeRef.current && seq === authReqSeqRef.current && isDemo) {
        await loginAs('admin');
      }
    };

    void bootstrap();
  });

  onDestroy(() => {
    activeRef.current = false;
    clearScheduledRefresh();
    disconnectRealtime();
  });

  const liveOnline = realtimeStatus.value.ws === 'connected' || realtimeStatus.value.sse === 'connected';
  const liveLabel =
    realtimeStatus.value.ws === 'connected' && realtimeStatus.value.sse === 'connected'
      ? 'WS + SSE Live'
      : realtimeStatus.value.ws === 'connected'
        ? 'WS Live'
        : realtimeStatus.value.sse === 'connected'
          ? 'SSE Live'
          : currentUser.value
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
          <RcBadge status={ORDER_STATUS_BADGE[row.status] || 'secondary'} size="sm">
            {row.status.toUpperCase()}
          </RcBadge>
          {row.deletedAt ? (
            <RcBadge status="danger" variant="outline" size="sm">TRASHED</RcBadge>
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
      render: (row: OrderDto) => (
        <div class="fs-row" style="justify-content: flex-end;">
          {row.deletedAt ? (
            <RcButton
              size="sm"
              variant="outline"
              status="success"
              disabled={!canWrite}
              onClick={() => handleRestore(row)}
            >
              Restore
            </RcButton>
          ) : (
            <span class="fs-row">
              {row.status === 'draft' ? (
                <RcButton
                  size="sm"
                  variant="outline"
                  status="success"
                  disabled={!canConfirm}
                  onClick={() => handleConfirmOrder(row)}
                >
                  Confirm
                </RcButton>
              ) : null}
              <RcButton
                size="sm"
                variant="ghost"
                status="danger"
                disabled={!canDelete}
                onClick={() => handleSoftDelete(row)}
              >
                <RcIcon name="trash" size="14px" />
                <span>Delete</span>
              </RcButton>
            </span>
          )}
        </div>
      ),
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
                : currentUser.value
                  ? 'fs-live-pill-dot fs-live-pill-dot--connecting'
                  : 'fs-live-pill-dot'
            }
          />
          <span>{liveLabel}</span>
        </span>

        <a href="/__devtools" target="_blank" rel="noopener noreferrer" class="fs-ext-link">
          <RcIcon name="code" size="14px" />
          <span>API Explorer</span>
          <RcIcon name="external-link" size="12px" />
        </a>

        <a href="/admin" target="_blank" rel="noopener noreferrer" class="fs-ext-link">
          <RcIcon name="shield" size="14px" />
          <span>Admin Panel</span>
          <RcIcon name="external-link" size="12px" />
        </a>

        <RcTooltip text={isDark ? 'Switch to Light theme' : 'Switch to Dark theme'} position="bottom">
          <RcButton variant="outline" status="secondary" size="sm" onClick={() => toggleTheme()}>
            <RcIcon name={isDark ? 'sun' : 'moon'} size="15px" />
            <span>{isDark ? 'Light' : 'Dark'}</span>
          </RcButton>
        </RcTooltip>
      </div>
    </div>
  );

  return (
    <RcLayout navbar={navbar}>
      <div class="fs-page">
        <section class="fs-persona-bar" aria-label="Authentication Controls">
          <div class="fs-persona-bar-info">
            <h1 class="fs-persona-bar-title">
              {currentUser.value
                ? `Signed in: ${currentUser.value.fullName} (${currentUser.value.email})`
                : demoMode.value
                  ? 'Not signed in — select a demo persona or enter credentials'
                  : 'Sign in with your account credentials'}
            </h1>
            <p class="fs-persona-bar-desc">
              {currentUser.value
                ? `Role: ${currentUser.value.role} · ${currentUser.value.permissions.length} RBAC permissions active`
                : demoMode.value
                  ? 'Switch between Admin (full CRUD + Admin actions) and Viewer (read-only RBAC) to test live security gates.'
                  : 'Authenticate with your email and password to access live orders and customers.'}
            </p>
          </div>

          <div class="fs-persona-bar-controls">
            {currentUser.value ? (
              <RcBadge status={currentUser.value.role === 'ADMIN' ? 'primary' : 'info'}>
                {currentUser.value.role}
              </RcBadge>
            ) : null}

            {demoMode.value ? (
              <span class="fs-row">
                <RcButton
                  size="sm"
                  variant={currentUser.value?.role === 'ADMIN' ? 'filled' : 'outline'}
                  status="primary"
                  loading={authLoading.value}
                  onClick={() => loginAs('admin')}
                >
                  Login as Admin
                </RcButton>

                <RcButton
                  size="sm"
                  variant={currentUser.value?.role === 'VIEWER' ? 'filled' : 'outline'}
                  status="info"
                  loading={authLoading.value}
                  onClick={() => loginAs('viewer')}
                >
                  Login as Viewer
                </RcButton>
              </span>
            ) : null}

            {currentUser.value ? (
              <RcButton size="sm" variant="ghost" status="secondary" onClick={signOut}>
                Sign Out
              </RcButton>
            ) : null}
          </div>
        </section>

        {!currentUser.value ? (
          <RcCard title="Sign In" subtitle="Authenticate with POST /api/auth/login">
            <form class="fs-row" onSubmit={loginWithCredentials}>
              <RcInput
                type="email"
                placeholder="Email address"
                value={loginEmail.value}
                onInput={(e: Event) => {
                  loginEmail.value = readInputValue(e);
                }}
              />
              <RcInput
                type="password"
                placeholder="Password"
                value={loginPassword.value}
                onInput={(e: Event) => {
                  loginPassword.value = readInputValue(e);
                }}
              />
              <RcButton type="submit" status="primary" size="sm" loading={authLoading.value}>
                Sign In
              </RcButton>
            </form>
          </RcCard>
        ) : null}

        {apiError.value ? (
          <RcAlert status="danger" title="API Error">
            {apiError.value}
          </RcAlert>
        ) : null}

        {currentUser.value && currentUser.value.role === 'VIEWER' ? (
          <RcAlert status="info" title="Read-Only Viewer Session">
            Viewer has read access to Orders, Customers, and Admin metadata. Write actions (create, confirm, delete, restore) are guarded by RBAC and return 403 Forbidden.
          </RcAlert>
        ) : null}

        <section class="fs-kpi-grid" aria-label="Summary Metrics">
          <div class="fs-kpi">
            <span class="fs-kpi-label">Active Orders</span>
            <span class="fs-kpi-value">{stats.value.total}</span>
            <span class="fs-kpi-sub">{stats.value.deleted} in soft-delete trash</span>
          </div>
          <div class="fs-kpi">
            <span class="fs-kpi-label">Confirmed</span>
            <span class="fs-kpi-value">{stats.value.confirmed}</span>
            <span class="fs-kpi-sub">Optimistic lock verified</span>
          </div>
          <div class="fs-kpi">
            <span class="fs-kpi-label">Draft Queue</span>
            <span class="fs-kpi-value">{stats.value.drafts}</span>
            <span class="fs-kpi-sub">Awaiting confirmation</span>
          </div>
          <div class="fs-kpi">
            <span class="fs-kpi-label">Customers</span>
            <span class="fs-kpi-value">{stats.value.customers}</span>
            <span class="fs-kpi-sub">Linked via ORM N:1 relation</span>
          </div>
        </section>

        <div class="fs-main-grid">
          <RcCard
            title="Live Orders"
            subtitle="Transactional CRUD, optimistic version locking, soft-delete restore, and instant WS/SSE sync"
            headerActions={
              <div class="fs-row">
                <RcToggle
                  checked={showDeleted.value}
                  label="Show Deleted"
                  onChange={(checked: boolean) => {
                    showDeleted.value = Boolean(checked);
                    void refreshData(Boolean(checked));
                  }}
                />
                <RcButton
                  size="sm"
                  variant="outline"
                  status="secondary"
                  disabled={!currentUser.value || loadingData.value}
                  onClick={() => refreshData(showDeleted.value)}
                >
                  <RcIcon name="refresh" size="14px" />
                  <span>Refresh</span>
                </RcButton>
                <RcButton
                  size="sm"
                  status="primary"
                  disabled={!canWrite || customers.value.length === 0}
                  onClick={openCreateDialog}
                >
                  <RcIcon name="plus" size="14px" />
                  <span>New Order</span>
                </RcButton>
              </div>
            }
          >
            {loadingData.value && orders.value.length === 0 ? (
              <div class="fs-row" style="justify-content: center; padding: 2rem;">
                <RcSpinner size="md" status="primary" />
              </div>
            ) : (
              <RcTable
                columns={orderColumns}
                rows={orders.value}
                rowKey="id"
                emptyText={currentUser.value ? 'No orders found.' : 'Sign in above to load live orders.'}
              />
            )}
          </RcCard>

          <div class="fs-stack">
            <RcCard title="Customers" subtitle="Directory with live order volume">
              <div class="fs-customer-list">
                {customers.value.length === 0 ? (
                  <div class="fs-muted">
                    {currentUser.value ? 'No customers found.' : 'Sign in to view customers.'}
                  </div>
                ) : (
                  customers.value.map((cust) => (
                    <div key={cust.id} class="fs-customer-item">
                      <div class="fs-customer-item-meta">
                        <div class="fs-customer-item-company">{cust.company}</div>
                        <div class="fs-customer-item-contact">
                          {cust.name} · {cust.email}
                        </div>
                      </div>
                      <div class="fs-customer-item-stats">
                        <RcBadge status={TIER_BADGE[cust.tier] || 'secondary'} size="sm">
                          {cust.tier}
                        </RcBadge>
                        <span class="fs-muted">
                          {cust.orderCount} order(s) · {formatCustomerVolume(cust)}
                        </span>
                      </div>
                    </div>
                  ))
                )}
              </div>
            </RcCard>

            <RcCard title="Live Event Stream" subtitle="Real-time events pushed via /ws/orders & /api/orders/stream">
              {liveEvents.value.length === 0 ? (
                <div class="fs-muted">
                  Create, confirm, delete, or restore an order to see live push frames arrive here.
                </div>
              ) : (
                <ul class="fs-event-list">
                  {liveEvents.value.map((item) => (
                    <li key={item.id} class="fs-event-item">
                      <div class="fs-row">
                        <RcBadge status={item.transport === 'ws' ? 'primary' : 'info'} size="sm">
                          {item.transport.toUpperCase()}
                        </RcBadge>
                        <span class="fs-mono">{item.type}</span>
                        <span>{item.detail}</span>
                      </div>
                      <span class="fs-muted">{item.timestamp}</span>
                    </li>
                  ))}
                </ul>
              )}
            </RcCard>
          </div>
        </div>
      </div>
    </RcLayout>
  );
}

if (typeof document !== 'undefined') {
  const ui = nulweldUI({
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
