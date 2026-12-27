import crypto from 'node:crypto';
import { DataSource } from '@nulweld/orm';
import {
  AuthGuard,
  ConfigService,
  Controller,
  Ctx,
  EventBus,
  ForbiddenException,
  Get,
  HttpCode,
  Injectable,
  JwtService,
  Logger,
  Post,
  RequirePermissions,
  ServiceUnavailableException,
  TooManyRequestsException,
  UnauthorizedException,
  UseGuards,
  defineGateway,
  inject,
  sse,
  type CanActivate,
  type ExecutionContext,
  type OnModuleDestroy,
  type OnModuleInit,
  type SseEvent,
  type WebSocketGatewayRuntime,
} from '@nulweld/server';
import type { OrderRealtimeEvent } from '@workspace/erp-shared';
import { resolveActiveUserFromPayload, userHasPermission } from './auth.module.ts';
import { isProductionPosture, parseOriginList } from './env.ts';

export type { OrderRealtimeEvent };

export const ORDER_CHANGED_EVENT = 'orders.changed';
export const ORDERS_WS_ROOM = 'orders';
export const MAX_TICKETS_PER_USER = 10;
export const MAX_SSE_SUBSCRIBERS_PER_USER = 5;

const ALLOWED_WS_ROOMS = Object.freeze(new Set<string>([ORDERS_WS_ROOM]));
const MAX_ROOMS_PER_CLIENT = 4;
const MAX_SSE_QUEUE_SIZE = 100;
const MAX_SSE_SUBSCRIBERS = 200;
const REALTIME_TICKET_TTL_MS = 30_000;
const MAX_REALTIME_TICKETS = 2000;
const ALLOWED_DEV_REALTIME_ORIGINS = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i;

export function isAllowedRealtimeOrigin(
  originHeader: string,
  expectedOrigin: string,
  allowedOrigins: readonly string[] = [],
): boolean {
  const trimmed = originHeader.trim();
  if (!trimmed || trimmed.toLowerCase() === 'null') return false;
  let parsedOrigin: string;
  try {
    const parsedUrl = new URL(trimmed);
    if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') return false;
    parsedOrigin = parsedUrl.origin.toLowerCase();
  } catch {
    return false;
  }
  if (expectedOrigin && parsedOrigin === expectedOrigin.toLowerCase()) {
    return true;
  }
  for (const allowed of allowedOrigins) {
    if (allowed && parsedOrigin === allowed.toLowerCase()) {
      return true;
    }
  }
  if (!isProductionPosture() && ALLOWED_DEV_REALTIME_ORIGINS.test(parsedOrigin)) {
    return true;
  }
  return false;
}

interface SseSubscriber {
  userId: string;
  queue: Array<OrderRealtimeEvent & { seq: number }>;
  notify: (() => void) | null;
  closed: boolean;
}

interface RealtimeTicketRecord {
  userId: string;
  expiresAt: number;
}

/**
 * Coordinates live push updates from `EventBus` to both:
 * 1. Connected RFC 6455 WebSocket clients in the `orders` room (`/ws/orders`)
 * 2. Active Server-Sent Events streams (`GET /api/orders/stream`)
 * Also manages short-lived single-use opaque tickets so JWTs are never placed in URLs.
 */
@Injectable()
export class OrdersRealtimeHub implements OnModuleInit, OnModuleDestroy {
  private readonly logger: Logger;
  private gateway: WebSocketGatewayRuntime | null = null;
  private readonly sseSubscribers = new Set<SseSubscriber>();
  private readonly sseSubscribersByUser = new Map<string, Set<SseSubscriber>>();
  private readonly tickets = new Map<string, RealtimeTicketRecord>();
  private readonly ticketsByUser = new Map<string, Set<string>>();
  private unsubscribeBus: (() => void) | null = null;
  private eventSeq = 0;

  constructor(
    private readonly eventBus: EventBus,
    logger: Logger,
  ) {
    this.logger = logger.child('OrdersRealtimeHub');
  }

  onModuleInit(): void {
    this.unsubscribeBus = this.eventBus.on<OrderRealtimeEvent>(ORDER_CHANGED_EVENT, (payload) => {
      this.broadcastOrderEvent(payload);
    });
  }

  onModuleDestroy(): void {
    if (this.unsubscribeBus) {
      this.unsubscribeBus();
      this.unsubscribeBus = null;
    }
    for (const sub of this.sseSubscribers) {
      sub.closed = true;
      if (sub.notify) {
        const fn = sub.notify;
        sub.notify = null;
        fn();
      }
    }
    this.sseSubscribers.clear();
    this.sseSubscribersByUser.clear();
    this.tickets.clear();
    this.ticketsByUser.clear();
    this.gateway = null;
  }

  attachGateway(gateway: WebSocketGatewayRuntime): void {
    this.gateway = gateway;
  }

  private removeTicketFromUserBucket(userId: string, ticket: string): void {
    const userSet = this.ticketsByUser.get(userId);
    if (!userSet) return;
    userSet.delete(ticket);
    if (userSet.size === 0) {
      this.ticketsByUser.delete(userId);
    }
  }

  /**
   * Issue a single-use, short-lived opaque ticket bound to an authenticated user ID.
   * Enforces per-user ticket caps (evicting ONLY within that user's own bucket — never
   * evicting other users' tickets) and fails closed if global ticket capacity is saturated.
   */
  issueTicket(userId: string): { ticket: string; expiresIn: number } {
    const now = Date.now();
    for (const [key, rec] of this.tickets.entries()) {
      if (rec.expiresAt <= now) {
        this.tickets.delete(key);
        this.removeTicketFromUserBucket(rec.userId, key);
      }
    }

    let userBucket = this.ticketsByUser.get(userId);
    if (userBucket) {
      while (userBucket.size >= MAX_TICKETS_PER_USER) {
        const oldestUserKey = userBucket.values().next().value;
        if (!oldestUserKey) break;
        userBucket.delete(oldestUserKey);
        this.tickets.delete(oldestUserKey);
      }
      if (userBucket.size === 0) {
        this.ticketsByUser.delete(userId);
        userBucket = undefined;
      }
    }

    if (this.tickets.size >= MAX_REALTIME_TICKETS) {
      throw new ServiceUnavailableException('Realtime ticket capacity temporarily exceeded');
    }

    const ticket = crypto.randomBytes(32).toString('base64url');
    this.tickets.set(ticket, {
      userId,
      expiresAt: now + REALTIME_TICKET_TTL_MS,
    });
    if (!userBucket) {
      userBucket = new Set<string>();
      this.ticketsByUser.set(userId, userBucket);
    }
    userBucket.add(ticket);
    return { ticket, expiresIn: Math.floor(REALTIME_TICKET_TTL_MS / 1000) };
  }

  /**
   * Atomically consume a single-use realtime ticket and return its bound user ID, or `null`.
   */
  consumeTicket(rawTicket: string): string | null {
    const key = String(rawTicket || '').trim();
    if (!key) return null;
    const record = this.tickets.get(key);
    this.tickets.delete(key);
    if (!record) return null;
    this.removeTicketFromUserBucket(record.userId, key);
    if (record.expiresAt <= Date.now()) {
      return null;
    }
    return record.userId;
  }

  broadcastOrderEvent(event: OrderRealtimeEvent): void {
    this.eventSeq += 1;
    // Minimize PII: broadcast only non-PII operational metadata (never customer emails/names or actor emails)
    const envelope: OrderRealtimeEvent & { seq: number } = {
      seq: this.eventSeq,
      type: event.type,
      orderId: event.orderId,
      orderNumber: event.orderNumber,
      status: event.status,
      version: event.version,
      timestamp: event.timestamp || new Date().toISOString(),
    };

    if (this.gateway) {
      this.gateway.to(ORDERS_WS_ROOM).emit(envelope);
    }

    for (const sub of this.sseSubscribers) {
      if (sub.closed) continue;
      if (sub.queue.length >= MAX_SSE_QUEUE_SIZE) {
        sub.queue.shift();
      }
      sub.queue.push(envelope);
      if (sub.notify) {
        const wake = sub.notify;
        sub.notify = null;
        wake();
      }
    }

    this.logger.debug('Broadcasted order realtime event', {
      type: event.type,
      orderId: event.orderId,
      wsClients: this.gateway?.clients.size ?? 0,
      sseClients: this.sseSubscribers.size,
    });
  }

  reserveSseSubscriber(userId: string, requestSignal?: AbortSignal): {
    subscriber: SseSubscriber;
    release: () => void;
  } {
    if (this.sseSubscribers.size >= MAX_SSE_SUBSCRIBERS) {
      throw new ServiceUnavailableException('Maximum concurrent SSE subscriber limit reached');
    }
    const existingUserSubs = this.sseSubscribersByUser.get(userId);
    if (existingUserSubs && existingUserSubs.size >= MAX_SSE_SUBSCRIBERS_PER_USER) {
      throw new TooManyRequestsException(
        `Maximum concurrent SSE streams per user (${MAX_SSE_SUBSCRIBERS_PER_USER}) reached`,
      );
    }

    const subscriber: SseSubscriber = {
      userId,
      queue: [],
      notify: null,
      closed: false,
    };
    this.sseSubscribers.add(subscriber);
    let userSubs = existingUserSubs;
    if (!userSubs) {
      userSubs = new Set<SseSubscriber>();
      this.sseSubscribersByUser.set(userId, userSubs);
    }
    userSubs.add(subscriber);

    const subscribers = this.sseSubscribers;
    const subscribersByUser = this.sseSubscribersByUser;
    let cleanedUp = false;
    const release = () => {
      if (cleanedUp) return;
      cleanedUp = true;
      subscriber.closed = true;
      subscribers.delete(subscriber);
      const bucket = subscribersByUser.get(userId);
      if (bucket) {
        bucket.delete(subscriber);
        if (bucket.size === 0) {
          subscribersByUser.delete(userId);
        }
      }
      if (subscriber.notify) {
        const wake = subscriber.notify;
        subscriber.notify = null;
        wake();
      }
      if (requestSignal) {
        requestSignal.removeEventListener('abort', onReqAbort);
      }
    };

    const onReqAbort = () => {
      release();
    };
    if (requestSignal) {
      if (requestSignal.aborted) {
        release();
      } else {
        requestSignal.addEventListener('abort', onReqAbort, { once: true });
      }
    }

    return { subscriber, release };
  }

  streamForSubscriber(
    reservation: { subscriber: SseSubscriber; release: () => void },
    signal: AbortSignal,
  ): AsyncGenerator<SseEvent> {
    const { subscriber, release } = reservation;
    const onStreamAbort = () => {
      release();
    };
    if (signal.aborted) {
      release();
    } else {
      signal.addEventListener('abort', onStreamAbort, { once: true });
    }

    return (async function* streamEvents(): AsyncGenerator<SseEvent> {
      try {
        yield {
          event: 'connected',
          data: {
            stream: ORDERS_WS_ROOM,
            timestamp: new Date().toISOString(),
          },
        };

        while (!subscriber.closed && !signal.aborted) {
          if (subscriber.queue.length === 0) {
            await new Promise<void>((resolve) => {
              if (subscriber.closed || signal.aborted) {
                resolve();
                return;
              }
              subscriber.notify = resolve;
            });
          }
          while (subscriber.queue.length > 0 && !subscriber.closed && !signal.aborted) {
            const nextEvent = subscriber.queue.shift()!;
            yield {
              id: String(nextEvent.seq || Date.now()),
              event: nextEvent.type,
              data: nextEvent,
            };
          }
        }
      } finally {
        signal.removeEventListener('abort', onStreamAbort);
        release();
      }
    })();
  }

  createSseStream(signal: AbortSignal, userId: string): AsyncGenerator<SseEvent> {
    const reservation = this.reserveSseSubscriber(userId, signal);
    return this.streamForSubscriber(reservation, signal);
  }
}

/**
 * Auth & Origin guard for realtime endpoints (WebSocket `/ws/orders` and SSE `/api/orders/stream`).
 * - Validates `Origin` header when present (blocking Cross-Site WebSocket Hijacking).
 * - Accepts `Authorization: Bearer <jwt>` OR a single-use `?ticket=<opaque>` issued by `POST /api/orders/realtime-ticket`.
 * - Rejects raw `?token=<jwt>` in URLs so long-lived credentials never leak into access logs/history.
 * - Verifies active DB user state & live RBAC permissions (`orders.read`) on every connection.
 */
@Injectable()
export class RealtimeAuthGuard implements CanActivate {
  private readonly configService: ConfigService | null;

  constructor(
    private readonly jwtService: JwtService,
    private readonly dataSource: DataSource,
    private readonly hub: OrdersRealtimeHub,
  ) {
    this.configService = inject(ConfigService, { optional: true }) ?? null;
  }

  private getAllowedOrigins(): string[] {
    const cfgPublic = String(this.configService?.get('PUBLIC_ORIGIN') ?? '').trim();
    const cfgExtra = String(this.configService?.get('ALLOWED_REALTIME_ORIGINS') ?? '').trim();
    const publicOrigin = cfgPublic || String(process.env.PUBLIC_ORIGIN ?? '');
    const extraOrigins = cfgExtra || String(process.env.ALLOWED_REALTIME_ORIGINS ?? '');
    return parseOriginList([publicOrigin, ...parseOriginList(extraOrigins)]);
  }

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const originHeader = ctx.getHeader('origin');
    if (originHeader !== null && originHeader !== undefined && originHeader !== '') {
      const expectedOrigin = ctx.url?.origin && ctx.url.origin !== 'null' ? ctx.url.origin : '';
      if (!isAllowedRealtimeOrigin(originHeader, expectedOrigin, this.getAllowedOrigins())) {
        throw new ForbiddenException('Untrusted Origin header rejected for realtime connection');
      }
    }

    let payload: Record<string, any> | null = null;
    const authHeader = ctx.getHeader('authorization');
    if (authHeader && /^Bearer\s+/i.test(authHeader)) {
      const token = authHeader.replace(/^Bearer\s+/i, '').trim();
      if (!token) {
        throw new UnauthorizedException('Missing authentication token for realtime stream');
      }
      payload = this.jwtService.verify(token);
    } else if (typeof ctx.query?.ticket === 'string' && ctx.query.ticket.trim()) {
      const userId = this.hub.consumeTicket(ctx.query.ticket.trim());
      if (!userId) {
        throw new UnauthorizedException('Invalid or expired realtime ticket');
      }
      payload = { sub: userId };
    } else if (typeof ctx.query?.token === 'string' && ctx.query.token.trim()) {
      throw new UnauthorizedException(
        'Passing JWT tokens in query strings is forbidden; use Authorization header or POST /api/orders/realtime-ticket',
      );
    } else {
      throw new UnauthorizedException('Missing authentication credentials for realtime stream');
    }

    const user = await resolveActiveUserFromPayload(this.dataSource, payload);
    if (!user) {
      throw new UnauthorizedException('User account is inactive or no longer exists');
    }

    ctx.user = user;
    if (!userHasPermission(user, 'orders.read')) {
      throw new ForbiddenException('Missing required permission(s): orders.read');
    }
    return true;
  }
}

/**
 * Native RFC 6455 WebSocket Gateway at `/ws/orders`.
 * Joins every authenticated client to the `orders` room and broadcasts minimized order lifecycle events.
 */
export const OrdersGateway = defineGateway('/ws/orders', {
  name: 'OrdersGateway',
  // Origin/CSWSH enforcement is delegated to RealtimeAuthGuard (isAllowedRealtimeOrigin) so
  // dev-proxy upgrades (e.g. Origin http://127.0.0.1:3000 -> Host 127.0.0.1:4000) work outside
  // production while production enforces strict same-origin and untrusted/null origins return 403.
  allowedOrigins: '*',
  guards: [RealtimeAuthGuard],
  heartbeatIntervalMs: 30_000,
  setup() {
    const hub = inject(OrdersRealtimeHub);
    const logger = inject(Logger).child('OrdersGateway');

    return {
      onConnect(client, gw) {
        hub.attachGateway(gw);
        client.join(ORDERS_WS_ROOM);
        client.sendJson({
          type: 'connected',
          room: ORDERS_WS_ROOM,
          clientId: client.id,
          timestamp: new Date().toISOString(),
        });
        logger.debug('WebSocket client connected', {
          clientId: client.id,
        });
      },

      onMessage(client, rawData) {
        if (typeof rawData !== 'string') return;
        let parsed: any = null;
        try {
          parsed = JSON.parse(rawData);
        } catch {
          return;
        }
        if (parsed?.type === 'ping') {
          client.sendJson({ type: 'pong', timestamp: new Date().toISOString() });
        } else if (parsed?.type === 'subscribe' && typeof parsed.room === 'string') {
          const room = parsed.room.trim();
          if (!ALLOWED_WS_ROOMS.has(room)) {
            client.sendJson({
              type: 'error',
              code: 'INVALID_ROOM',
              message: 'Requested room is not allowed',
              timestamp: new Date().toISOString(),
            });
            return;
          }
          if (!client.rooms.has(room) && client.rooms.size >= MAX_ROOMS_PER_CLIENT) {
            client.sendJson({
              type: 'error',
              code: 'ROOM_LIMIT',
              message: 'Maximum room subscription limit reached',
              timestamp: new Date().toISOString(),
            });
            return;
          }
          client.join(room);
          client.sendJson({ type: 'subscribed', room, timestamp: new Date().toISOString() });
        }
      },

      onDisconnect(client, info) {
        logger.debug('WebSocket client disconnected', {
          clientId: client.id,
          code: info.code,
        });
      },
    };
  },
});

/**
 * Dedicated controller exposing short-lived realtime ticket issuance and the SSE stream.
 */
@Controller({ prefix: '/api/orders', name: 'OrdersStreamController', tags: ['Orders', 'Realtime'] })
export class OrdersStreamController {
  constructor(private readonly hub: OrdersRealtimeHub) {}

  @Post('/realtime-ticket', { summary: 'Issue a short-lived single-use opaque ticket for WS/SSE connections' })
  @HttpCode(200)
  @UseGuards(AuthGuard)
  @RequirePermissions('orders.read')
  issueTicket(@Ctx() ctx: ExecutionContext) {
    const userId = String(ctx.user?.id || ctx.user?.sub || '');
    if (!userId) {
      throw new UnauthorizedException('Authentication required');
    }
    return this.hub.issueTicket(userId);
  }

  @Get('/stream', { summary: 'Subscribe to live order lifecycle changes over Server-Sent Events (SSE)' })
  @UseGuards(RealtimeAuthGuard)
  stream(@Ctx() ctx: ExecutionContext) {
    const userId = String(ctx.user?.id || ctx.user?.sub || '');
    if (!userId) {
      throw new UnauthorizedException('Authentication required');
    }
    const isTicketAuth = typeof ctx.query?.ticket === 'string' && ctx.query.ticket.trim().length > 0;
    const reservation = this.hub.reserveSseSubscriber(userId, ctx.signal);
    return sse((signal) => this.hub.streamForSubscriber(reservation, signal), {
      signal: ctx.signal,
      heartbeatMs: 15_000,
      ...(isTicketAuth ? {} : { retry: 3000 }),
    });
  }
}
