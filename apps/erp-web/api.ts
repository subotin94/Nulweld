import { createTypedClient, HttpError } from '@nulweld/http';
import {
  CreateOrderFormSchema,
  type AuthUser,
  type CreateOrderFormValues,
  type CustomerDto,
  type CustomerSummary,
  type CustomersListResponse,
  type LoginResponse,
  type OrderCurrency,
  type OrderDto,
  type OrderItemDto,
  type OrderRealtimeMessage,
  type OrderStatus,
  type OrdersListResponse,
  type PersonaInfo,
  type PersonasResponse,
  type RealtimeTicketResponse,
} from '@workspace/erp-shared';

export {
  CreateOrderFormSchema,
  type AuthUser,
  type CreateOrderFormValues,
  type CustomerDto,
  type CustomerSummary,
  type CustomersListResponse,
  type LoginResponse,
  type OrderCurrency,
  type OrderDto,
  type OrderItemDto,
  type OrderRealtimeMessage,
  type OrderStatus,
  type OrdersListResponse,
  type PersonaInfo,
  type PersonasResponse,
  type RealtimeTicketResponse,
};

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
      response: CustomerDto;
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
    /** The session is no longer valid (401 while requesting a realtime ticket). Called at most once. */
    onSessionExpired?: () => void;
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
  let sseReconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let wsAttempt = 0;
  let sseAttempt = 0;
  let sessionExpiredNotified = false;

  async function fetchTicket(): Promise<string | null> {
    try {
      const res = await api.orders.realtimeTicket();
      return res?.ticket || null;
    } catch (err) {
      if (err instanceof HttpError && (err.status === 401 || err.status === 403)) {
        // Stop retrying if auth was revoked or denied. A 401 means the session itself is gone:
        // tell the app so it signs out instead of showing a signed-in UI with dead live feeds.
        if (err.status === 401 && !sessionExpiredNotified && !disposed) {
          sessionExpiredNotified = true;
          callbacks.onSessionExpired?.();
        }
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

  function scheduleSseReconnect(): void {
    if (disposed || sseReconnectTimer !== null) return;
    const baseDelay = Math.min(30_000, 1000 * Math.pow(2, sseAttempt));
    const jitter = Math.floor(Math.random() * 250);
    sseAttempt += 1;
    sseReconnectTimer = setTimeout(() => {
      sseReconnectTimer = null;
      if (!disposed) {
        void openSse();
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

    state.sse = 'connecting';
    emitStatus();

    const ticket = await fetchTicket();
    if (disposed) return;
    if (ticket === null) {
      // Auth rejected (401/403); do not reconnect
      state.sse = 'disconnected';
      emitStatus();
      return;
    }
    if (!ticket) {
      state.sse = 'disconnected';
      emitStatus();
      scheduleSseReconnect();
      return;
    }
    try {
      const source = new EventSource(`/api/orders/stream?ticket=${encodeURIComponent(ticket)}`);
      es = source;
      source.addEventListener('connected', () => {
        if (disposed || es !== source) return;
        sseAttempt = 0;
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
        // Close on error so native EventSource never replays an already-consumed single-use ticket,
        // then reconnect with exponential backoff and a freshly issued ticket.
        source.close();
        es = null;
        state.sse = 'disconnected';
        emitStatus();
        scheduleSseReconnect();
      });
    } catch {
      state.sse = 'disconnected';
      emitStatus();
      scheduleSseReconnect();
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
      if (sseReconnectTimer !== null) {
        clearTimeout(sseReconnectTimer);
        sseReconnectTimer = null;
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
