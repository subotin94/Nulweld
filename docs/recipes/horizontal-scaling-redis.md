# Horizontal Scaling with Redis (`ioredis`)

When scaling a Nulweld API across multiple replicas (Kubernetes Pods, ECS tasks, or PM2 cluster workers), two in-process defaults should be backed by Redis:

1. **Rate limiting (`ThrottleGuard` & `rateLimit()`):** Replace `MemoryRateLimitStore` with an atomic Redis `RateLimitStore`.
2. **WebSocket rooms (`defineGateway()`):** Bridge room broadcasts across replicas with Redis Pub/Sub.

> **Note:** Core `@nulweld/*` packages have zero external dependencies. Consumer applications install `ioredis` directly (`npm install ioredis`).

```bash
npm install ioredis
```

---

## 1. Distributed `RateLimitStore` Backed by `ioredis`

Both `ThrottleGuard` (`packages/server/throttle.js`) and `rateLimit()` (`packages/server/security.js`) accept any `store` implementing:

```ts
interface RateLimitStore {
  increment(key: string, windowMs: number, limit?: number): Promise<{ count: number; resetTime: number }>;
  close?(): Promise<void> | void;
}
```

Use an atomic Lua script (`INCR` + `PEXPIRE` on first hit + `PTTL`) so a process crash between commands can never leave keys without a TTL:

```ts
// rate-limit-redis.store.ts
import Redis from 'ioredis';

const FIXED_WINDOW_LUA = `
local count = redis.call('INCR', KEYS[1])
if count == 1 then
  redis.call('PEXPIRE', KEYS[1], ARGV[1])
  return { count, tonumber(ARGV[1]) }
end
local pttl = redis.call('PTTL', KEYS[1])
if pttl < 0 then
  redis.call('PEXPIRE', KEYS[1], ARGV[1])
  pttl = tonumber(ARGV[1])
end
return { count, pttl }
`;

export class RedisRateLimitStore {
  private readonly redis: Redis;
  private readonly prefix: string;
  private readonly ownsClient: boolean;

  constructor(options: { url?: string; client?: Redis; prefix?: string; onError?: (err: Error) => void } = {}) {
    this.ownsClient = !options.client;
    this.redis = options.client ?? new Redis(options.url ?? process.env.REDIS_URL ?? 'redis://127.0.0.1:6379', {
      maxRetriesPerRequest: 2,
      enableReadyCheck: true,
    });
    // Always attach an 'error' listener on ioredis clients to prevent unhandled EventEmitter crashes
    if (this.ownsClient || this.redis.listenerCount('error') === 0) {
      this.redis.on('error', (err) => {
        if (options.onError) options.onError(err);
        else console.error('[RedisRateLimitStore] Redis error:', err.message);
      });
    }
    this.prefix = options.prefix ?? 'nulweld:rl:';
  }

  async increment(key: string, windowMs: number, _limit?: number): Promise<{ count: number; resetTime: number }> {
    const safeKey = `${this.prefix}${String(key).slice(0, 256)}`;
    const [count, pttl] = (await this.redis.eval(FIXED_WINDOW_LUA, 1, safeKey, String(windowMs))) as [number, number];
    return {
      count: Number(count),
      resetTime: Date.now() + Math.max(1, Number(pttl)),
    };
  }

  async close(): Promise<void> {
    if (this.ownsClient) {
      await this.redis.quit();
    }
  }
}
```

### Wiring into `ThrottleGuard` and `rateLimit()`

```ts
import { AuthGuard, ThrottleGuard, createServer, rateLimit } from '@nulweld/server';
import { AppModule } from './app.module.ts';
import { RedisRateLimitStore } from './rate-limit-redis.store.ts';

const redisStore = new RedisRateLimitStore({ url: process.env.REDIS_URL });

const app = await createServer(AppModule, { autoInit: false, shutdownHooks: true, trustProxy: 1 });

// Option A — Global ThrottleGuard (supports per-route @Throttle() and @SkipThrottle())
// Register BEFORE AuthGuard so floods are rejected before JWT/scrypt verification.
app.useGlobalGuards(
  new ThrottleGuard({
    limit: 120,
    ttlMs: 60_000,
    store: redisStore,
    trustProxy: 1,
  }),
  AuthGuard
);

// Option B — Path-scoped rateLimit() middleware sharing the exact same store
app.use(
  rateLimit({
    windowMs: 60_000,
    limit: 20,
    store: redisStore,
    trustProxy: 1,
  }),
  { path: '/api/auth/*' }
);

// Cleanly close the Redis connection on SIGTERM/SIGINT
app.onDestroy(() => redisStore.close());

await app.init();
await app.listen({ port: Number(process.env.PORT || 8080), host: '0.0.0.0' });
```

---

## 2. Multi-Replica WebSocket Room Fanout via Redis Pub/Sub

`WebSocketGatewayRuntime` (`defineGateway`) tracks sockets and rooms in local memory per replica. To broadcast events across all replicas, publish room messages to a Redis channel using dedicated `pub` and `sub` connections (Redis requires a separate connection once `SUBSCRIBE` is active):

```ts
// ws-redis-fanout.service.ts
import crypto from 'node:crypto';
import Redis from 'ioredis';
import {
  Injectable,
  JwtService,
  UnauthorizedException,
  defineGateway,
  inject,
  safeJsonParse,
  type CanActivate,
  type ExecutionContext,
  type WebSocketGatewayRuntime,
} from '@nulweld/server';

const CHANNEL = 'nulweld:ws:orders';

// Note: Browser `new WebSocket(url)` cannot set custom `Authorization` headers.
// For browser clients, authenticate via short-lived opaque `?ticket=` tokens (minted by an
// authenticated HTTP endpoint, as in `apps/erp-api/orders.gateway.ts`) or `HttpOnly`/`SameSite`
// session cookies combined with strict `allowedOrigins`. The Bearer header guard below suits
// server-to-server or native clients.
@Injectable()
export class WsJwtAuthGuard implements CanActivate {
  constructor(private readonly jwtService: JwtService) {}

  canActivate(ctx: ExecutionContext): boolean {
    const authz = ctx.getHeader('authorization') || '';
    const match = /^Bearer\s+(\S+)$/i.exec(authz);
    if (!match) {
      throw new UnauthorizedException('Missing Bearer token for WebSocket upgrade');
    }
    ctx.user = this.jwtService.verify(match[1]);
    return true;
  }
}

@Injectable()
export class WsRedisFanoutService {
  private readonly instanceId = crypto.randomUUID();
  private readonly pub = new Redis(process.env.REDIS_URL ?? 'redis://127.0.0.1:6379');
  private readonly sub = new Redis(process.env.REDIS_URL ?? 'redis://127.0.0.1:6379');
  private gateway: WebSocketGatewayRuntime | null = null;

  constructor() {
    // Attach 'error' listeners on both pub and sub clients so transient Redis disconnects never crash Node
    this.pub.on('error', (err) => {
      console.error('[WsRedisFanoutService] Redis pub error:', err.message);
    });
    this.sub.on('error', (err) => {
      console.error('[WsRedisFanoutService] Redis sub error:', err.message);
    });
  }

  attach(gateway: WebSocketGatewayRuntime) {
    this.gateway = gateway;
  }

  async onModuleInit() {
    await this.sub.subscribe(CHANNEL);
    this.sub.on('message', (_channel, raw) => {
      if (!this.gateway) return;
      try {
        const msg = safeJsonParse(raw, 'Redis pub/sub message') as {
          origin?: unknown;
          scope?: 'room' | 'all';
          room?: unknown;
          payload?: unknown;
        };
        if (!msg || typeof msg !== 'object') return;
        // Origin replica already delivered locally; only forward remote events
        if (msg.origin === this.instanceId) return;
        if (msg.scope === 'room') {
          if (typeof msg.room !== 'string' || !msg.room) return;
          this.gateway.broadcastToRoom(msg.room, msg.payload);
        } else if (msg.scope === 'all') {
          this.gateway.broadcast(msg.payload);
        }
        // Messages without an explicit valid scope are dropped — never silently fall back to global broadcast
      } catch {
        // Ignore malformed or prototype-polluting pub/sub messages
      }
    });
  }

  async publishToRoom(room: string, payload: unknown) {
    if (typeof room !== 'string' || !room) {
      throw new Error('Room name must be a non-empty string');
    }
    // 1. Deliver immediately to local clients on this replica
    this.gateway?.broadcastToRoom(room, payload);
    // 2. Fan out to peer replicas
    await this.pub.publish(CHANNEL, JSON.stringify({ origin: this.instanceId, scope: 'room', room, payload }));
  }

  async publishGlobal(payload: unknown) {
    this.gateway?.broadcast(payload);
    await this.pub.publish(CHANNEL, JSON.stringify({ origin: this.instanceId, scope: 'all', payload }));
  }

  async onModuleDestroy() {
    await this.sub.unsubscribe(CHANNEL).catch(() => {});
    await Promise.allSettled([this.sub.quit(), this.pub.quit()]);
  }
}

export const OrdersGateway = defineGateway('/ws/orders', {
  name: 'OrdersGateway',
  allowedOrigins: (process.env.CORS_ORIGINS || process.env.ALLOWED_ORIGINS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean),
  trustProxy: true,
  maxPayloadBytes: 64 * 1024,
  guards: [WsJwtAuthGuard],
  setup() {
    const fanout = inject(WsRedisFanoutService);

    return {
      onConnect(client, gw) {
        const tenantId = client.user?.tenantId;
        if (typeof tenantId !== 'string' || !tenantId) {
          client.close(4003, 'Missing tenant');
          return;
        }
        fanout.attach(gw);
        client.join(`tenant:${tenantId}`);
      },
      onMessage(client, raw) {
        // Never blindly rebroadcast arbitrary client frames to a room.
        // Parse inbound control frames safely and publish domain events from authenticated HTTP services.
        if (typeof raw !== 'string') return;
        try {
          const msg = safeJsonParse(raw, 'WebSocket frame') as { type?: unknown };
          if (msg?.type === 'ping') {
            client.send(JSON.stringify({ type: 'pong', ts: Date.now() }));
          }
        } catch {
          client.close(1003, 'Invalid frame');
        }
      },
    };
  },
});
```

### Publishing Events from Authenticated HTTP Services

Keep room broadcasts server-authoritative by injecting `WsRedisFanoutService` into your domain services rather than rebroadcasting unverified WebSocket client payloads:

```ts
// orders.service.ts
@Injectable()
export class OrdersService {
  constructor(private readonly fanout: WsRedisFanoutService) {}

  async updateOrderStatus(tenantId: string, orderId: string, status: string) {
    // 1. Validate DTO & enforce tenant authorization + database update first
    // 2. Broadcast the authoritative state change to all replicas in the tenant room
    await this.fanout.publishToRoom(`tenant:${tenantId}`, {
      type: 'order.updated',
      orderId,
      status,
    });
  }
}
```

Register `WsRedisFanoutService` and `WsJwtAuthGuard` in module `providers`, and `OrdersGateway` in module `gateways` (or via `app.registerGateway(OrdersGateway)`), and any service in your app can inject `WsRedisFanoutService` to push live updates to all replicas seamlessly.
