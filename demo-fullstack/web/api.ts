import { createTypedClient, HttpError } from '@nulweld/http';
import { s } from '@nulweld/schema';
import type { Infer } from '@nulweld/schema';

export type OrderStatus = 'draft' | 'confirmed' | 'shipped' | 'cancelled';
export type OrderCurrency = 'EUR' | 'USD';

export interface AuthUser {
  id: string;
  email: string;
  fullName: string;
  role: 'ADMIN' | 'VIEWER' | string;
  permissions: string[];
  active: boolean;
  createdAt?: string;
}

export interface LoginResponse {
  accessToken: string;
  tokenType: 'Bearer';
  user: AuthUser;
}

export interface CustomerSummary {
  id: string;
  name: string;
  email: string;
  company: string;
  tier: 'standard' | 'priority' | 'enterprise';
  orderCount: number;
  orderVolume: string | null;
  primaryCurrency?: string | null;
  orderTotalsByCurrency?: Record<string, string>;
  createdAt?: string;
}

export interface PersonaInfo {
  key: 'admin' | 'viewer';
  label: string;
  fullName: string;
  email: string;
  role: string;
  description: string;
}

export interface PersonasResponse {
  demoMode: boolean;
  personas: PersonaInfo[];
}

export interface RealtimeTicketResponse {
  ticket: string;
  expiresIn: number;
}

export interface OrderItemDto {
  id: string;
  orderId?: string;
  sku: string;
  description: string;
  quantity: number;
  unitPrice: string;
}

export interface OrderDto {
  id: string;
  orderNumber: string;
  customerId: string;
  status: OrderStatus;
  totalAmount: string;
  currency: OrderCurrency;
  notes: string | null;
  version: number;
  createdAt: string;
  updatedAt: string;
  deletedAt: string | null;
  customer?: {
    id: string;
    name: string;
    email: string;
    company: string;
    tier: string;
  } | null;
  items?: OrderItemDto[];
}

export interface OrdersListResponse {
  items: OrderDto[];
  total: number;
  page: number;
  pageSize: number;
}

export interface CustomersListResponse {
  items: CustomerSummary[];
  total: number;
}

export interface OrderRealtimeMessage {
  type: 'connected' | 'order.created' | 'order.confirmed' | 'order.deleted' | 'order.restored' | 'order.updated' | 'pong';
  orderId?: string;
  orderNumber?: string;
  status?: string;
  version?: number;
  actor?: string;
  room?: string;
  timestamp: string;
}

export const CreateOrderFormSchema = s.object({
  orderNumber: s.string().trim().min(3, 'Order number must be at least 3 characters').max(64),
  customerId: s.string().uuid('Please choose a valid customer'),
  currency: s.enum(['EUR', 'USD'] as const).default('EUR'),
  sku: s.string().trim().min(2, 'SKU is required').max(64),
  description: s.string().trim().min(3, 'Item description is required').max(200),
  quantity: s.coerce.number().int().min(1, 'Quantity must be at least 1'),
  unitPrice: s.coerce.number().positive('Unit price must be greater than 0'),
  notes: s.string().max(1000).optional(),
});

export type CreateOrderFormValues = Infer<typeof CreateOrderFormSchema>;

export interface FullstackApiContracts {
  auth: {
    login: {
      method: 'POST';
      path: '/api/auth/login';
      body: { email: string; password: string };
      response: LoginResponse;
    };
    demoLogin: {
      method: 'POST';
      path: '/api/auth/demo-login';
      body: { persona: 'admin' | 'viewer' };
      response: LoginResponse;
    };
    personas: {
      method: 'GET';
      path: '/api/auth/personas';
      response: PersonasResponse;
    };
    me: {
      method: 'GET';
      path: '/api/auth/me';
      response: AuthUser;
    };
  };
  orders: {
    list: {
      method: 'GET';
      path: '/api/orders';
      query?: { page?: number; pageSize?: number; status?: OrderStatus; withDeleted?: boolean };
      response: OrdersListResponse;
    };
    getOne: {
      method: 'GET';
      path: '/api/orders/:id';
      params: { id: string };
      response: OrderDto;
    };
    create: {
      method: 'POST';
      path: '/api/orders';
      body: {
        orderNumber: string;
        customerId: string;
        currency: OrderCurrency;
        notes?: string | null;
        items: Array<{ sku: string; description: string; quantity: number; unitPrice: number }>;
      };
      response: OrderDto;
    };
    confirm: {
      method: 'POST';
      path: '/api/orders/:id/confirm';
      params: { id: string };
      body: { version: number };
      response: OrderDto;
    };
    remove: {
      method: 'DELETE';
      path: '/api/orders/:id';
      params: { id: string };
      response: { deleted: true; soft: true; id: string };
    };
    restore: {
      method: 'POST';
      path: '/api/orders/:id/restore';
      params: { id: string };
      response: OrderDto;
    };
    realtimeTicket: {
      method: 'POST';
      path: '/api/orders/realtime-ticket';
      response: RealtimeTicketResponse;
    };
  };
  customers: {
    list: {
      method: 'GET';
      path: '/api/customers';
      response: CustomersListResponse;
    };
    create: {
      method: 'POST';
      path: '/api/customers';
      body: { name: string; email: string; company: string; tier: 'standard' | 'priority' | 'enterprise' };
      response: CustomerSummary;
    };
  };
  health: {
    ready: {
      method: 'GET';
      path: '/health/ready';
      response: { status: string; checks: Record<string, { status: string; durationMs?: number }> };
    };
  };
}

export const FULLSTACK_ROUTES = {
  auth: {
    login: 'POST /api/auth/login',
    demoLogin: 'POST /api/auth/demo-login',
    personas: 'GET /api/auth/personas',
    me: 'GET /api/auth/me',
  },
  orders: {
    list: 'GET /api/orders',
    getOne: 'GET /api/orders/:id',
    create: 'POST /api/orders',
    confirm: 'POST /api/orders/:id/confirm',
    remove: 'DELETE /api/orders/:id',
    restore: 'POST /api/orders/:id/restore',
    realtimeTicket: 'POST /api/orders/realtime-ticket',
  },
  customers: {
    list: 'GET /api/customers',
    create: 'POST /api/customers',
  },
  health: {
    ready: 'GET /health/ready',
  },
} as const;

let activeBearerToken: string | null = null;

export function setAuthToken(token: string | null): void {
  activeBearerToken = token;
}

export function getAuthToken(): string | null {
  return activeBearerToken;
}

export const api = createTypedClient<FullstackApiContracts>({
  baseUrl: '',
  routes: FULLSTACK_ROUTES,
  onRequest(config) {
    if (activeBearerToken && !config.headers.Authorization) {
      config.headers.Authorization = `Bearer ${activeBearerToken}`;
    }
    return config;
  },
});

export function extractErrorMessage(err: unknown): string {
  if (err instanceof HttpError) {
    const body = err.body;
    if (body && typeof body === 'object') {
      if (typeof body.detail === 'string' && body.detail) return body.detail;
      if (typeof body.message === 'string' && body.message) return body.message;
      if (typeof body.title === 'string' && body.title) return body.title;
    }
    return err.message;
  }
  if (err instanceof Error) return err.message;
  return String(err || 'Unexpected error');
}

export interface RealtimeConnectionHandle {
  close(): void;
}

/**
 * Connect to `/ws/orders` (RFC 6455 WebSocket) and `/api/orders/stream` (SSE) using
 * short-lived single-use tickets obtained over `Authorization: Bearer` (never putting JWTs in URLs),
 * with exponential WebSocket reconnect backoff.
 */
export function connectOrdersRealtime(
  _token: string,
  callbacks: {
    onStatusChange: (status: { ws: 'connecting' | 'connected' | 'disconnected'; sse: 'connecting' | 'connected' | 'disconnected' }) => void;
    onOrderEvent: (event: OrderRealtimeMessage, transport: 'ws' | 'sse') => void;
  },
): RealtimeConnectionHandle {
  let disposed = false;
  const state = {
    ws: 'connecting' as 'connecting' | 'connected' | 'disconnected',
    sse: 'connecting' as 'connecting' | 'connected' | 'disconnected',
  };

  const emitStatus = () => {
    if (!disposed) {
      callbacks.onStatusChange({ ...state });
    }
  };
  emitStatus();

  let ws: WebSocket | null = null;
  let es: EventSource | null = null;
  let wsReconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let wsAttempt = 0;

  async function fetchTicket(): Promise<string | null> {
    try {
      const res = await api.orders.realtimeTicket();
      return res?.ticket || null;
    } catch (err) {
      if (err instanceof HttpError && (err.status === 401 || err.status === 403)) {
        // Stop retrying if auth was revoked or denied
        return null;
      }
      return '';
    }
  }

  function scheduleWsReconnect(): void {
    if (disposed || wsReconnectTimer !== null) return;
    const baseDelay = Math.min(30_000, 1000 * Math.pow(2, wsAttempt));
    const jitter = Math.floor(Math.random() * 250);
    wsAttempt += 1;
    wsReconnectTimer = setTimeout(() => {
      wsReconnectTimer = null;
      if (!disposed) {
        void openWebSocket();
      }
    }, baseDelay + jitter);
  }

  async function openWebSocket(): Promise<void> {
    if (disposed || typeof WebSocket === 'undefined' || typeof location === 'undefined') {
      state.ws = 'disconnected';
      emitStatus();
      return;
    }

    state.ws = 'connecting';
    emitStatus();

    const ticket = await fetchTicket();
    if (disposed) return;
    if (ticket === null) {
      // Auth rejected; do not reconnect
      state.ws = 'disconnected';
      emitStatus();
      return;
    }
    if (!ticket) {
      state.ws = 'disconnected';
      emitStatus();
      scheduleWsReconnect();
      return;
    }

    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const wsUrl = `${proto}//${location.host}/ws/orders?ticket=${encodeURIComponent(ticket)}`;
    try {
      const socket = new WebSocket(wsUrl);
      ws = socket;
      socket.addEventListener('open', () => {
        if (disposed || ws !== socket) return;
        wsAttempt = 0;
        state.ws = 'connected';
        emitStatus();
      });
      socket.addEventListener('message', (ev) => {
        if (disposed || ws !== socket || typeof ev.data !== 'string') return;
        try {
          const parsed = JSON.parse(ev.data) as OrderRealtimeMessage;
          callbacks.onOrderEvent(parsed, 'ws');
        } catch {
          // Ignore non-JSON frames
        }
      });
      socket.addEventListener('close', () => {
        if (disposed || ws !== socket) return;
        ws = null;
        state.ws = 'disconnected';
        emitStatus();
        scheduleWsReconnect();
      });
      socket.addEventListener('error', () => {
        if (disposed || ws !== socket) return;
        state.ws = 'disconnected';
        emitStatus();
      });
    } catch {
      state.ws = 'disconnected';
      emitStatus();
      scheduleWsReconnect();
    }
  }

  async function openSse(): Promise<void> {
    if (disposed || typeof EventSource === 'undefined') {
      state.sse = 'disconnected';
      emitStatus();
      return;
    }
    const ticket = await fetchTicket();
    if (disposed) return;
    if (!ticket) {
      state.sse = 'disconnected';
      emitStatus();
      return;
    }
    try {
      const source = new EventSource(`/api/orders/stream?ticket=${encodeURIComponent(ticket)}`);
      es = source;
      source.addEventListener('connected', () => {
        if (disposed || es !== source) return;
        state.sse = 'connected';
        emitStatus();
      });
      const sseTypes = ['order.created', 'order.confirmed', 'order.deleted', 'order.restored', 'order.updated'];
      for (const evtName of sseTypes) {
        source.addEventListener(evtName, (ev: Event) => {
          if (disposed || es !== source) return;
          const msgEv = ev as MessageEvent;
          if (typeof msgEv.data !== 'string') return;
          try {
            const parsed = JSON.parse(msgEv.data) as OrderRealtimeMessage;
            callbacks.onOrderEvent(parsed, 'sse');
          } catch {
            // Ignore malformed payload
          }
        });
      }
      source.addEventListener('error', () => {
        if (disposed || es !== source) return;
        // Close on error so native EventSource never replays an already-consumed single-use ticket
        source.close();
        es = null;
        state.sse = 'disconnected';
        emitStatus();
      });
    } catch {
      state.sse = 'disconnected';
      emitStatus();
    }
  }

  void openWebSocket();
  void openSse();

  return {
    close() {
      disposed = true;
      if (wsReconnectTimer !== null) {
        clearTimeout(wsReconnectTimer);
        wsReconnectTimer = null;
      }
      if (ws) {
        try {
          ws.close();
        } catch {
          // ignore
        }
        ws = null;
      }
      if (es) {
        try {
          es.close();
        } catch {
          // ignore
        }
        es = null;
      }
    },
  };
}
