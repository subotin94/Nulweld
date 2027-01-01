# Production Integrations: Stripe, S3/R2, OIDC/Entra ID & OpenTelemetry

Nulweld's core `@nulweld/*` packages ship with **0 external dependencies**, while your application is plain Node.js 24 ESM and works seamlessly with any npm SDK. These copy-paste recipes cover the four most common production integrations.

---

## 1. Stripe Webhook HMAC Verification (`@RawBodyCapture()` / `rawBody: true`)

Webhook HMAC signatures must be computed over the **exact unmodified raw bytes** before JSON parsing. `@nulweld/server` provides opt-in bounded raw-body capture via `@RawBodyCapture({ maxBytes })` (decorator mode) or `rawBody: { maxBytes }` (`defineController` mode), which populates `ctx.rawBody` (`Buffer`) before guards and handlers run.

```bash
npm install stripe
```

### Decorator Style (`@RawBodyCapture`)

```ts
import Stripe from 'stripe';
import {
  BadRequestException,
  Controller,
  Ctx,
  Post,
  Public,
  RawBodyCapture,
  type ExecutionContext,
} from '@nulweld/server';

const stripe = new Stripe(process.env.STRIPE_SECRET_KEY!);

@Controller('/api/webhooks')
export class WebhooksController {
  @Post('/stripe')
  @Public()
  @RawBodyCapture({ maxBytes: 256 * 1024 })
  async handleStripe(@Ctx() ctx: ExecutionContext) {
    const signature = ctx.getHeader('stripe-signature');
    if (!signature || !ctx.rawBody) {
      throw new BadRequestException('Missing Stripe signature or raw request body');
    }

    let event: Stripe.Event;
    try {
      event = stripe.webhooks.constructEvent(
        ctx.rawBody,
        signature,
        process.env.STRIPE_WEBHOOK_SECRET!
      );
    } catch {
      throw new BadRequestException('Invalid Stripe webhook signature');
    }

    switch (event.type) {
      case 'invoice.paid':
        // Idempotently mark invoice paid using event.id
        break;
      case 'customer.subscription.deleted':
        // Downgrade tenant plan
        break;
    }

    return { received: true, id: event.id };
  }
}
```

### Zero-Compile Functional Style (`defineController` + `rawBody`)

```ts
import type Stripe from 'stripe';
import { BadRequestException, defineController, route } from '@nulweld/server';

export const WebhooksController = defineController('/api/webhooks', {
  setup() {
    return {
      stripe: route.post('/stripe', {
        public: true,
        rawBody: { maxBytes: 256 * 1024 },
        async handler(ctx) {
          const sig = ctx.getHeader('stripe-signature');
          if (!sig || !ctx.rawBody) throw new BadRequestException('Missing signature');
          let event: Stripe.Event;
          try {
            event = stripe.webhooks.constructEvent(ctx.rawBody, sig, process.env.STRIPE_WEBHOOK_SECRET!);
          } catch {
            throw new BadRequestException('Invalid Stripe signature');
          }
          return { received: true, id: event.id };
        },
      }),
    };
  },
});
```

---

## 2. Streaming Uploads to Amazon S3 / Cloudflare R2

```bash
npm install @aws-sdk/client-s3 @aws-sdk/lib-storage
```

Because `@nulweld/server`'s route dispatcher parses `ctx.body` before invoking controller handlers, **large binary uploads (tens or hundreds of MB)** should be streamed directly from `ctx.request.body` inside a **path-scoped middleware** (where the raw Web `ReadableStream` has not yet been buffered into RAM) with an explicit byte-limit transform:

```ts
import crypto from 'node:crypto';
import { Readable, Transform, compose } from 'node:stream';
import { S3Client } from '@aws-sdk/client-s3';
import { Upload } from '@aws-sdk/lib-storage';
import {
  JwtService,
  PayloadTooLargeException,
  UnauthorizedException,
  UnsupportedMediaTypeException,
  type ExecutionContext,
} from '@nulweld/server';

const ALLOWED_MIME = new Set(['application/pdf', 'image/png', 'image/jpeg', 'image/webp']);
const MAX_UPLOAD_BYTES = 100 * 1024 * 1024; // 100 MiB

const s3 = new S3Client({
  region: process.env.S3_REGION ?? 'auto',
  // Set endpoint for Cloudflare R2 / MinIO; omit for standard AWS S3
  endpoint: process.env.S3_ENDPOINT || undefined,
  credentials: {
    accessKeyId: process.env.S3_ACCESS_KEY_ID!,
    secretAccessKey: process.env.S3_SECRET_ACCESS_KEY!,
  },
});

export function createS3UploadMiddleware(jwtService: JwtService) {
  return async function s3UploadMiddleware(ctx: ExecutionContext, next: () => Promise<any>) {
    if (ctx.method !== 'PUT') return next();

    // Verify Bearer token before touching the body stream
    const authz = ctx.getHeader('authorization') || '';
    const match = /^Bearer\s+(\S+)$/i.exec(authz);
    if (!match) throw new UnauthorizedException('Missing Bearer token');
    const user = jwtService.verify(match[1]);
    const rawSub = typeof user?.sub === 'string' ? user.sub : '';
    if (!rawSub) throw new UnauthorizedException('Missing subject claim');
    // Constrain the S3 user prefix to safe identifier chars (or hash opaque subjects) to prevent `../` traversal
    const safeSub = /^[a-zA-Z0-9_-]{1,128}$/.test(rawSub)
      ? rawSub
      : crypto.createHash('sha256').update(rawSub).digest('hex');

    const contentType = (ctx.getHeader('content-type') || '').split(';', 1)[0].trim().toLowerCase();
    if (!ALLOWED_MIME.has(contentType)) {
      throw new UnsupportedMediaTypeException(`Unsupported upload type "${contentType}"`);
    }

    const bodyStream = ctx.request.body;
    if (!bodyStream) {
      return Response.json({ error: 'Empty upload body' }, { status: 400 });
    }

    // Mark body consumed so downstream pipeline never re-reads it
    (ctx as any)._bodyParsed = true;

    let bytesReceived = 0;
    const limiter = new Transform({
      transform(chunk, _enc, cb) {
        bytesReceived += chunk.length;
        if (bytesReceived > MAX_UPLOAD_BYTES) {
          cb(new PayloadTooLargeException(`Upload exceeded ${MAX_UPLOAD_BYTES} bytes`));
          return;
        }
        cb(null, chunk);
      },
    });

    const objectKey = `uploads/${safeSub}/${crypto.randomUUID()}`;
    const nodeStream = compose(Readable.fromWeb(bodyStream as any), limiter);

    const upload = new Upload({
      client: s3,
      params: {
        Bucket: process.env.S3_BUCKET!,
        Key: objectKey,
        Body: nodeStream,
        ContentType: contentType,
      },
      queueSize: 4,
      partSize: 5 * 1024 * 1024,
    });

    await upload.done();
    return Response.json({ key: objectKey, bytes: bytesReceived, contentType }, { status: 201 });
  };
}

// Mount in main.ts (after app.init(), before app.listen()):
// Mount path-scoped `rateLimit()` ahead of the upload middleware to cap concurrent upload abuse:
// app.use(rateLimit({ windowMs: 60_000, limit: 20 }), { path: '/api/uploads/stream' });
// app.use(createS3UploadMiddleware(app.get(JwtService)), { path: '/api/uploads/stream' });
```

> **Tip:** Mount a path-scoped `rateLimit()` middleware ahead of `createS3UploadMiddleware` (middleware runs before route guards like `ThrottleGuard`). For direct browser uploads >100 MB, consider returning short-lived presigned PUT URLs (`@aws-sdk/s3-request-presigner`) from a normal JSON route so file bytes go directly from the browser to S3/R2.

---

## 3. OIDC / Microsoft Entra ID JWT Verification (`RS256` JWKS — Zero Extra Deps)

Node 24's built-in `fetch()` and `crypto.createPublicKey({ key: jwk, format: 'jwk' })` combine directly with `@nulweld/server`'s `JwtService` to verify Microsoft Entra ID, Auth0, Okta, Keycloak, or Google OIDC tokens with **zero external dependencies** and strict `algorithms: ['RS256']` enforcement:

```ts
// oidc-auth.guard.ts
import crypto from 'node:crypto';
import {
  Injectable,
  JwtService,
  ROUTE_META_KEYS,
  UnauthorizedException,
  type ExecutionContext,
} from '@nulweld/server';

interface OidcConfig {
  jwksUri: string;      // e.g. `https://login.microsoftonline.com/${tenantId}/discovery/v2.0/keys`
  issuer: string;       // e.g. `https://login.microsoftonline.com/${tenantId}/v2.0`
  audience: string;     // Application (client) ID or api://<app-id>
  cacheTtlMs?: number;  // default 10 minutes
}

@Injectable()
export class OidcAuthGuard {
  private readonly jwt = new JwtService({ algorithm: 'RS256', algorithms: ['RS256'] });
  private keysByKid = new Map<string, crypto.KeyObject>();
  private cacheExpiresAt = 0;
  private lastRefreshAt = 0;
  private refreshPromise: Promise<void> | null = null;
  private readonly config: OidcConfig;

  constructor(config: OidcConfig) {
    this.config = config;
  }

  private async refreshJwks(now: number): Promise<void> {
    // Deduplicate concurrent JWKS refreshes (thundering-herd protection)
    if (this.refreshPromise) {
      return this.refreshPromise;
    }

    // Enforce 30s minimum cooldown regardless of cacheExpiresAt to prevent unknown-kid DoS & outage floods
    if (this.lastRefreshAt > 0 && now - this.lastRefreshAt < 30_000) {
      throw new UnauthorizedException('Unknown JWT signing key');
    }

    this.lastRefreshAt = now;
    const task = (async () => {
      const res = await fetch(this.config.jwksUri, { signal: AbortSignal.timeout(5_000) });
      if (!res.ok) {
        throw new UnauthorizedException('Unable to load OIDC JWKS');
      }
      const { keys } = (await res.json()) as { keys?: Array<Record<string, any>> };
      const nextMap = new Map<string, crypto.KeyObject>();
      for (const jwk of keys ?? []) {
        if (
          jwk.kty === 'RSA' &&
          typeof jwk.kid === 'string' &&
          jwk.kid.length > 0 &&
          (!jwk.use || jwk.use === 'sig') &&
          (!jwk.alg || jwk.alg === 'RS256')
        ) {
          try {
            nextMap.set(jwk.kid, crypto.createPublicKey({ key: jwk, format: 'jwk' }));
          } catch {
            // Skip malformed JWK entries so one invalid key cannot reject valid signing keys
          }
        }
      }
      this.keysByKid = nextMap;
      this.cacheExpiresAt = Date.now() + (this.config.cacheTtlMs ?? 10 * 60_000);
    })();

    this.refreshPromise = task;
    try {
      await task;
    } finally {
      if (this.refreshPromise === task) {
        this.refreshPromise = null;
      }
    }
  }

  private async getSigningKey(kid: string): Promise<crypto.KeyObject> {
    const now = Date.now();
    const cached = this.keysByKid.get(kid);
    if (cached && now < this.cacheExpiresAt) {
      return cached;
    }

    await this.refreshJwks(now);

    const resolved = this.keysByKid.get(kid);
    if (!resolved) {
      throw new UnauthorizedException('JWT signing key not found in JWKS');
    }
    return resolved;
  }

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    if (ctx.getMetadata(ROUTE_META_KEYS.PUBLIC)) return true;

    const authz = ctx.getHeader('authorization') || '';
    const match = /^Bearer\s+(\S+)$/i.exec(authz);
    if (!match) throw new UnauthorizedException('Missing Bearer token');

    const token = match[1];
    const decoded = this.jwt.decode(token);
    const kid = decoded?.header?.kid;
    if (decoded?.header?.alg !== 'RS256' || typeof kid !== 'string' || !kid) {
      throw new UnauthorizedException('Invalid OIDC JWT header');
    }

    const publicKey = await this.getSigningKey(kid);
    const claims = this.jwt.verify(token, {
      algorithms: ['RS256'], // strict allowlist — blocks alg:none & HS256 key confusion
      publicKey,
      issuer: this.config.issuer,
      audience: this.config.audience,
      clockToleranceSec: 5,
    });

    ctx.user = {
      sub: claims.sub,
      email: claims.preferred_username ?? claims.email,
      tenantId: claims.tid,
      roles: Array.isArray(claims.roles) ? claims.roles : [],
      scopes: typeof claims.scp === 'string' ? claims.scp.split(' ') : [],
    };
    return true;
  }
}

// Wire globally in main.ts:
// app.useGlobalGuards(
//   new OidcAuthGuard({
//     jwksUri: `https://login.microsoftonline.com/${process.env.ENTRA_TENANT_ID}/discovery/v2.0/keys`,
//     issuer: `https://login.microsoftonline.com/${process.env.ENTRA_TENANT_ID}/v2.0`,
//     audience: process.env.ENTRA_CLIENT_ID!,
//   })
// );
```

Because `RequestPipeline` runs `enforceRouteRbac(ctx)` after guards even with custom auth guards, `@RequireRoles(...)`, `@RequirePermissions(...)`, and `@RequireAnyPermission(...)` continue to work automatically with `OidcAuthGuard`.

---

## 4. OpenTelemetry Tracing & Metrics via `diagnostics_channel`

```bash
npm install @opentelemetry/api @opentelemetry/sdk-node @opentelemetry/exporter-trace-otlp-http
```

### Option A: Drop-In `createOpenTelemetryBridge`

Connect Nulweld's built-in `diagnostics_channel` streams (`nulweld:http:request`, `nulweld:orm:query`, `nulweld:ws:message`) directly to any `@opentelemetry/api` `Tracer` and `Meter`:

```ts
import { metrics, trace } from '@opentelemetry/api';
import { createOpenTelemetryBridge, createServer } from '@nulweld/server';
import { AppModule } from './app.module.ts';

const otelBridge = createOpenTelemetryBridge({
  tracer: trace.getTracer('erp-api'),
  meter: metrics.getMeter('erp-api'),
});

const app = await createServer(AppModule, { autoInit: false, shutdownHooks: true });

// Unsubscribe all diagnostics_channel listeners cleanly on shutdown
app.onDestroy(() => otelBridge.close());

await app.init();
await app.listen({ port: Number(process.env.PORT || 8080), host: '0.0.0.0' });
```

### Option B: Direct `node:diagnostics_channel` Subscription (Any APM)

For custom collectors (Datadog, Honeycomb, Sentry, New Relic) or zero-dependency structured telemetry, subscribe directly to the built-in channels:

```ts
import diagnosticsChannel from 'node:diagnostics_channel';
import { subscribeOrmQueries } from '@nulweld/orm';

const onHttp = (msg: {
  method: string;
  pathname: string;
  status: number;
  durationMs: number;
  requestId?: string;
  traceId?: string;
}) => {
  // Forward HTTP span/metric to your APM
};

const onWs = (msg: {
  gateway: string;
  path: string;
  clientId: string;
  isBinary: boolean;
  bytes: number;
}) => {
  // Forward WebSocket message count/bytes
};

diagnosticsChannel.subscribe('nulweld:http:request', onHttp);
diagnosticsChannel.subscribe('nulweld:ws:message', onWs);
const unsubscribeOrm = subscribeOrmQueries((msg) => {
  // { sql, params, durationMs, dialect, rowCount, entity, operation, inTransaction, error }
});

// On shutdown:
// diagnosticsChannel.unsubscribe('nulweld:http:request', onHttp);
// diagnosticsChannel.unsubscribe('nulweld:ws:message', onWs);
// unsubscribeOrm();
```
