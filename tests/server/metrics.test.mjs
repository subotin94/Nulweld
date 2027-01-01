import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import diagnostics_channel from 'node:diagnostics_channel';
import net from 'node:net';

import {
  AuthGuard,
  AuthModule,
  JwtService,
  METRICS_OPTIONS,
  MetricsModule,
  MetricsRegistry,
  MetricsService,
  OrmModule,
  PROMETHEUS_CONTENT_TYPE,
  RequireRoles,
  WS_OPCODES,
  computeWebSocketAccept,
  createOpenTelemetryBridge,
  createServer,
  defineController,
  defineGateway,
  defineModule,
  encodeWsFrame,
  inject,
  route,
} from '../../packages/server/index.js';
import { DataSource, defineEntity } from '../../packages/orm/index.js';

/**
 * Minimal zero-dep RFC 6455 client for live WebSocket telemetry tests.
 */
function connectRawWs(port, path = '/ws/metrics') {
  return new Promise((resolve, reject) => {
    const key = crypto.randomBytes(16).toString('base64');
    const expectedAccept = computeWebSocketAccept(key);
    const socket = net.connect({ host: '127.0.0.1', port }, () => {
      const req = [
        `GET ${path} HTTP/1.1`,
        `Host: 127.0.0.1:${port}`,
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Key: ${key}`,
        'Sec-WebSocket-Version: 13',
        '',
        '',
      ].join('\r\n');
      socket.write(req);
    });

    let upgraded = false;
    let handshakeBuf = Buffer.alloc(0);
    let frameBuf = Buffer.alloc(0);
    const receivedFrames = [];
    const waiters = [];

    function parseServerFrames(chunk) {
      frameBuf = Buffer.concat([frameBuf, chunk]);
      while (frameBuf.length >= 2) {
        const opcode = frameBuf[0] & 0x0f;
        let len = frameBuf[1] & 0x7f;
        let offset = 2;
        if (len === 126) {
          if (frameBuf.length < 4) return;
          len = frameBuf.readUInt16BE(2);
          offset = 4;
        } else if (len === 127) {
          if (frameBuf.length < 10) return;
          len = Number(frameBuf.readBigUInt64BE(2));
          offset = 10;
        }
        if (frameBuf.length < offset + len) return;
        const payload = frameBuf.subarray(offset, offset + len);
        frameBuf = frameBuf.subarray(offset + len);
        const frame = {
          opcode,
          payload,
          text: opcode === WS_OPCODES.TEXT ? payload.toString('utf8') : null,
        };
        if (waiters.length > 0) waiters.shift()(frame);
        else receivedFrames.push(frame);
      }
    }

    socket.on('data', (chunk) => {
      if (!upgraded) {
        handshakeBuf = Buffer.concat([handshakeBuf, chunk]);
        const sep = handshakeBuf.indexOf('\r\n\r\n');
        if (sep === -1) return;
        const headerText = handshakeBuf.subarray(0, sep).toString('utf8');
        const rest = handshakeBuf.subarray(sep + 4);
        const statusCode = Number(headerText.split('\r\n', 1)[0].split(' ')[1]);
        upgraded = true;
        if (statusCode !== 101) {
          resolve({ statusCode, socket });
          return;
        }
        assert.ok(headerText.includes(`Sec-WebSocket-Accept: ${expectedAccept}`));
        if (rest.length > 0) parseServerFrames(rest);
        resolve({
          statusCode,
          socket,
          sendText: (text) => socket.write(encodeWsFrame(WS_OPCODES.TEXT, text, { mask: true })),
          sendBinary: (buf) => socket.write(encodeWsFrame(WS_OPCODES.BINARY, buf, { mask: true })),
          nextFrame: (timeoutMs = 2000) => {
            if (receivedFrames.length > 0) return Promise.resolve(receivedFrames.shift());
            return new Promise((res, rej) => {
              const t = setTimeout(() => rej(new Error('Timed out waiting for WS frame')), timeoutMs);
              waiters.push((f) => {
                clearTimeout(t);
                res(f);
              });
            });
          },
          close: () => {
            try {
              socket.write(encodeWsFrame(WS_OPCODES.CLOSE, Buffer.from([0x03, 0xe8]), { mask: true }));
              socket.end();
            } catch {
              // ignore
            }
          },
        });
      } else {
        parseServerFrames(chunk);
      }
    });

    socket.once('error', reject);
  });
}

describe('@nulweld/server Metrics & Observability (MetricsRegistry, MetricsModule, OTel Bridge)', () => {
  // ==========================================================================
  // 1. MetricsRegistry: Prometheus 0.0.4 Format, Validation, & Escaping
  // ==========================================================================
  it('renders valid Prometheus v0.0.4 text format for counter, gauge, and histogram with strict validation and escaping', () => {
    const registry = new MetricsRegistry();
    assert.equal(registry.contentType, 'text/plain; version=0.0.4; charset=utf-8');
    assert.equal(PROMETHEUS_CONTENT_TYPE, 'text/plain; version=0.0.4; charset=utf-8');

    // Strict metric name validation
    assert.throws(() => registry.counter('123_invalid', 'bad'), TypeError);
    assert.throws(() => registry.counter('bad-hyphen', 'bad'), TypeError);
    assert.throws(() => registry.counter('has space', 'bad'), TypeError);
    assert.throws(() => registry.counter('', 'bad'), TypeError);
    assert.throws(() => registry.counter('a'.repeat(257), 'bad'), TypeError);

    // Strict label name validation (including prototype-pollution & reserved Prometheus __* & histogram le)
    assert.throws(() => registry.counter('good_name', 'help', { labelNames: ['1bad'] }), TypeError);
    assert.throws(() => registry.counter('good_name2', 'help', { labelNames: ['__reserved'] }), TypeError);
    assert.throws(() => registry.counter('good_name3', 'help', { labelNames: ['__proto__'] }), TypeError);
    assert.throws(() => registry.counter('good_name4', 'help', { labelNames: ['constructor'] }), TypeError);
    assert.throws(() => registry.counter('good_name5', 'help', { labelNames: ['prototype'] }), TypeError);
    assert.throws(() => registry.histogram('bad_hist', 'help', { labelNames: ['le'] }), TypeError);

    // Counter with special characters in HELP and label values (\, ", \n, \r)
    const counter = registry.counter('app_events_total', 'Events with "quotes" \\ slash\nand newline', {
      labelNames: ['kind', 'detail'],
    });
    counter.inc({ kind: 'auth', detail: 'bad "token" \\ line1\nline2\r' });
    counter.inc({ detail: 'bad "token" \\ line1\nline2\r', kind: 'auth' }, 4); // label order agnostic
    assert.equal(counter.get({ kind: 'auth', detail: 'bad "token" \\ line1\nline2\r' }), 5);

    // Counter monotonicity & undeclared label rejection
    assert.throws(() => counter.inc({ kind: 'auth', detail: 'x' }, -1), RangeError);
    assert.throws(() => counter.inc({ kind: 'auth', detail: 'x' }, Number.NaN), RangeError);
    assert.throws(() => counter.inc({ kind: 'auth', unknown: 'y' }), TypeError);

    // Type conflict rejection
    assert.throws(() => registry.gauge('app_events_total', 'conflict'), /already registered/);

    // Gauge operations + dynamic collector
    let dynamicVal = 7;
    const gauge = registry.gauge('app_queue_depth', 'Queued jobs', {
      collect(g) {
        g.set(dynamicVal);
      },
    });
    gauge.set(3);
    gauge.inc(2);
    gauge.dec(1);
    assert.equal(gauge.get(), 4);

    // Histogram cumulative buckets, +Inf, _sum, _count
    const hist = registry.histogram('app_latency_seconds', 'Latency histogram', {
      labelNames: ['op'],
      buckets: [0.5, 0.05, 0.1, 0.1, Infinity], // unsorted + duplicate + Infinity normalized cleanly
    });
    assert.deepEqual([...hist.buckets], [0.05, 0.1, 0.5]);
    hist.observe({ op: 'read' }, 0.02);
    hist.observe({ op: 'read' }, 0.08);
    hist.observe({ op: 'read' }, 0.75);
    assert.throws(() => hist.observe({ op: 'read' }, Number.POSITIVE_INFINITY), RangeError);

    const endTimer = hist.startTimer({ op: 'write' });
    const elapsed = endTimer();
    assert.ok(elapsed >= 0 && Number.isFinite(elapsed));

    const snap = hist.get({ op: 'read' });
    assert.equal(snap.count, 3);
    assert.ok(Math.abs(snap.sum - 0.85) < 1e-9);
    assert.deepEqual(snap.buckets, { '0.05': 1, '0.1': 2, '0.5': 2, '+Inf': 3 });

    const out = registry.renderPrometheus();
    // Verify HELP escaping (no raw injected newline!)
    assert.ok(out.includes('# HELP app_events_total Events with "quotes" \\\\ slash\\nand newline\n'));
    assert.ok(out.includes('# TYPE app_events_total counter\n'));
    // Verify label value escaping (\ -> \\, " -> \", \n -> \n, \r stripped)
    assert.ok(out.includes('app_events_total{kind="auth",detail="bad \\"token\\" \\\\ line1\\nline2"} 5\n'));
    // Verify scrape-time gauge collector ran
    assert.ok(out.includes('# TYPE app_queue_depth gauge\napp_queue_depth 7\n'));
    // Verify histogram cumulative Prometheus lines
    assert.ok(out.includes('# TYPE app_latency_seconds histogram\n'));
    assert.ok(out.includes('app_latency_seconds_bucket{op="read",le="0.05"} 1\n'));
    assert.ok(out.includes('app_latency_seconds_bucket{op="read",le="0.1"} 2\n'));
    assert.ok(out.includes('app_latency_seconds_bucket{op="read",le="0.5"} 2\n'));
    assert.ok(out.includes('app_latency_seconds_bucket{op="read",le="+Inf"} 3\n'));
    assert.ok(out.includes('app_latency_seconds_count{op="read"} 3\n'));
    assert.ok(out.endsWith('\n'));

    // Ensure no raw unescaped newline ever leaked inside any label value
    for (const line of out.trim().split('\n')) {
      if (!line || line.startsWith('#')) continue;
      assert.match(line, /^[a-zA-Z_:][a-zA-Z0-9_:]*(\{[^}]*\})?\s+[+-]?(?:\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|NaN|Inf)$/);
    }
  });

  // ==========================================================================
  // 2. Cardinality-Cap Overflow Protection (Memory DoS Defense)
  // ==========================================================================
  it('caps series cardinality per metric and maps excess labels to a single __overflow__ bucket', () => {
    const defaultReg = new MetricsRegistry();
    assert.equal(defaultReg.maxSeriesPerMetric, 500);
    assert.throws(() => new MetricsRegistry({ maxSeriesPerMetric: 0 }), RangeError);
    assert.throws(() => new MetricsRegistry({ maxSeriesPerMetric: -5 }), RangeError);
    assert.throws(() => new MetricsRegistry({ maxSeriesPerMetric: 1.5 }), RangeError);

    const reg = new MetricsRegistry({ maxSeriesPerMetric: 5 });
    const reqCounter = reg.counter('http_requests_total', 'Requests', { labelNames: ['method', 'path'] });
    const adHocCounter = reg.counter('adhoc_events_total', 'Ad-hoc');
    const latHist = reg.histogram('http_latency_seconds', 'Latency', {
      labelNames: ['path'],
      buckets: [0.1, 1],
    });
    const activeGauge = reg.gauge('session_gauge', 'Sessions', { labelNames: ['session'] });

    // Flood 500 unique attacker-controlled paths
    for (let i = 0; i < 500; i++) {
      reqCounter.inc({ method: 'GET', path: `/attacker/${i}` });
      adHocCounter.inc({ url: `/u/${i}` });
      latHist.observe({ path: `/attacker/${i}` }, 0.05);
      activeGauge.set({ session: `sess-${i}` }, i);
    }

    // Re-increment an existing tracked series AND explicitly pass '__overflow__' (must not duplicate!)
    reqCounter.inc({ method: 'GET', path: '/attacker/0' }, 3);
    reqCounter.inc({ method: '__overflow__', path: '__overflow__' }, 2);

    assert.equal(reqCounter.seriesCount, 6); // 5 normal + 1 __overflow__
    assert.equal(reqCounter.overflowCount, 495);
    assert.equal(reqCounter.get({ method: 'GET', path: '/attacker/0' }), 4);
    assert.equal(reqCounter.get({ method: '__overflow__', path: '__overflow__' }), 497);

    assert.equal(adHocCounter.seriesCount, 6);
    assert.equal(adHocCounter.overflowCount, 495);

    assert.equal(latHist.seriesCount, 6);
    assert.equal(latHist.overflowCount, 495);
    assert.equal(latHist.get({ path: '__overflow__' }).count, 495);

    assert.equal(activeGauge.seriesCount, 6);
    assert.equal(activeGauge.overflowCount, 495);
    assert.equal(activeGauge.get({ session: '__overflow__' }), 499);

    const rendered = reg.renderPrometheus();
    // Exactly one overflow line per counter/gauge and zero duplicate label-sets
    const overflowMatches = rendered.match(/^http_requests_total\{method="__overflow__",path="__overflow__"\} 497$/gm);
    assert.equal(overflowMatches?.length, 1);
    assert.ok(rendered.includes('adhoc_events_total{overflow="__overflow__"} 495\n'));
    assert.ok(rendered.includes('http_latency_seconds_count{path="__overflow__"} 495\n'));
    assert.ok(rendered.includes('session_gauge{session="__overflow__"} 499\n'));
  });

  // ==========================================================================
  // 3. Live HTTP + ORM + WS diagnostics_channel capture & Default Node Gauges
  // ==========================================================================
  it('captures live HTTP, ORM (SQLite), and RFC 6455 WS telemetry, Node memory/event-loop lag gauges, and ORM pool stats', async () => {
    const ItemEntity = defineEntity({
      name: 'MetricItem',
      table: 'metric_items',
      columns: {
        id: { type: 'integer', primary: true, generated: 'increment' },
        title: { type: 'varchar' },
      },
    });

    const dataSource = new DataSource({
      type: 'sqlite',
      database: ':memory:',
      entities: [ItemEntity],
      synchronize: true,
    });
    await dataSource.initialize();

    // Also attach a mock pooled DataSource (matching native PostgresDriver/MysqlDriver poolStats shape)
    // and a pg.Pool-shaped DataSource to verify pool gauge scraping
    const mockNativePoolDs = {
      name: 'primary-mysql',
      type: 'mysql',
      dialect: { name: 'mysql' },
      isInitialized: true,
      driver: {
        poolStats: { total: 8, active: 3, idle: 5, waiting: 1 },
      },
    };
    const mockPgPoolDs = {
      name: 'analytics-pg',
      type: 'postgres',
      dialect: { name: 'postgres' },
      isInitialized: true,
      driver: {
        pool: { totalCount: 10, idleCount: 6, waitingCount: 2 },
      },
    };

    const DemoController = defineController('/api', {
      setup() {
        const metrics = inject(MetricsService);
        const customCounter = metrics.counter('demo_hits_total', 'Custom business hits');
        return {
          items: route.get('/items', async () => {
            customCounter.inc();
            const repo = dataSource.getRepository(ItemEntity);
            await repo.insert({ title: 'widget' });
            const rows = await repo.find();
            return { count: rows.length };
          }),
          boom: route.get('/fail-sql', async () => {
            try {
              await dataSource.query('SELECT * FROM nonexistent_table_xyz');
            } catch {
              // swallow after ORM diagnostics event emitted with error
            }
            return { ok: true };
          }),
        };
      },
    });

    const MetricsWsGateway = defineGateway('/ws/metrics', {
      name: 'MetricsWsGateway',
      onMessage(client, data) {
        client.send(Buffer.isBuffer(data) ? `bin:${data.length}` : `txt:${data}`);
      },
    });

    const AppModule = defineModule({
      name: 'LiveMetricsApp',
      imports: [
        MetricsModule.forRoot({
          prefix: 'nulweld_',
          collectDefaultMetrics: true,
          collectDiagnostics: true,
          maxSeriesPerMetric: 50,
          dataSource: [dataSource, mockNativePoolDs],
        }),
      ],
      controllers: [DemoController],
      gateways: [MetricsWsGateway],
    });

    const app = await createServer(AppModule, {
      accessLog: false,
      shutdownHooks: false,
      logger: { level: 'silent' },
    });

    try {
      const metricsService = app.get(MetricsService);
      const metricsRegistry = app.get(MetricsRegistry);
      const metricsOpts = app.get(METRICS_OPTIONS);
      assert.strictEqual(metricsService.registry, metricsRegistry);
      assert.equal(metricsOpts.prefix, 'nulweld_');
      assert.equal(metricsService.isEventLoopMonitorEnabled, true);

      // Register second pooled DS dynamically
      const unregisterPg = metricsService.registerDataSource(mockPgPoolDs);

      // 1. Live HTTP via app.fetch AND live TCP listen()
      const r1 = await app.fetch('/api/items');
      assert.equal(r1.status, 200);
      const r2 = await app.fetch('/api/fail-sql');
      assert.equal(r2.status, 200);

      const { port, url } = await app.listen(0);
      const liveRes = await fetch(`${url}/api/items`);
      assert.equal(liveRes.status, 200);

      // 2. Live WebSocket text + binary frames
      const ws = await connectRawWs(port, '/ws/metrics');
      assert.equal(ws.statusCode, 101);
      ws.sendText('hello-metrics');
      const f1 = await ws.nextFrame();
      assert.equal(f1.text, 'txt:hello-metrics');
      ws.sendBinary(Buffer.from([1, 2, 3, 4, 5]));
      const f2 = await ws.nextFrame();
      assert.equal(f2.text, 'bin:5');
      ws.close();

      // Give monitorEventLoopDelay a brief tick to record event loop delay samples
      await new Promise((r) => setTimeout(r, 35));

      // 3. Scrape /metrics
      const scrapeRes = await app.fetch('/metrics');
      assert.equal(scrapeRes.status, 200);
      assert.equal(scrapeRes.headers.get('content-type'), PROMETHEUS_CONTENT_TYPE);
      assert.equal(scrapeRes.headers.get('cache-control'), 'no-store');
      const text = await scrapeRes.text();

      // HTTP metrics
      assert.ok(text.includes('nulweld_http_requests_total{method="GET",path="/api/items",status="200"} 2\n'));
      assert.ok(text.includes('nulweld_http_requests_total{method="GET",path="/api/fail-sql",status="200"} 1\n'));
      assert.ok(text.includes('nulweld_http_request_duration_seconds_count{method="GET",path="/api/items"} 2\n'));

      // ORM metrics (ok + error)
      assert.match(text, /nulweld_orm_queries_total\{dialect="sqlite",operation="[^"]+",entity="[^"]+",status="ok"\}/);
      assert.match(text, /nulweld_orm_queries_total\{dialect="sqlite",operation="query",entity="raw",status="error"\} 1/);
      assert.match(text, /nulweld_orm_query_duration_seconds_count\{dialect="sqlite"/);

      // WebSocket metrics (text + binary)
      assert.ok(text.includes('nulweld_ws_messages_total{gateway="MetricsWsGateway",path="/ws/metrics",type="text"} 1\n'));
      assert.ok(text.includes('nulweld_ws_messages_total{gateway="MetricsWsGateway",path="/ws/metrics",type="binary"} 1\n'));
      assert.ok(text.includes('nulweld_ws_message_bytes_total{gateway="MetricsWsGateway",path="/ws/metrics",type="text"} 13\n'));
      assert.ok(text.includes('nulweld_ws_message_bytes_total{gateway="MetricsWsGateway",path="/ws/metrics",type="binary"} 5\n'));

      // Custom business metric
      assert.ok(text.includes('nulweld_demo_hits_total 2\n'));

      // Default Node.js memory & event-loop lag gauges
      const rssMatch = /^process_resident_memory_bytes (\d+(?:\.\d+)?)$/m.exec(text);
      const heapMatch = /^nodejs_heap_size_used_bytes (\d+(?:\.\d+)?)$/m.exec(text);
      const p50Match = /^nodejs_eventloop_lag_p50_seconds ([0-9.eE+-]+)$/m.exec(text);
      const p99Match = /^nodejs_eventloop_lag_p99_seconds ([0-9.eE+-]+)$/m.exec(text);
      assert.ok(rssMatch && Number(rssMatch[1]) > 0, 'expected positive process_resident_memory_bytes');
      assert.ok(heapMatch && Number(heapMatch[1]) > 0, 'expected positive nodejs_heap_size_used_bytes');
      assert.ok(p50Match && Number(p50Match[1]) >= 0, 'expected finite nodejs_eventloop_lag_p50_seconds');
      assert.ok(p99Match && Number(p99Match[1]) >= 0, 'expected finite nodejs_eventloop_lag_p99_seconds');

      // ORM DataSource up & pool stats gauges (native poolStats + pg.Pool totalCount/idleCount/waitingCount)
      assert.ok(text.includes('nulweld_orm_datasource_up{datasource="default",dialect="sqlite"} 1\n'));
      assert.ok(text.includes('nulweld_orm_datasource_up{datasource="primary-mysql",dialect="mysql"} 1\n'));
      assert.ok(text.includes('nulweld_orm_pool_connections{datasource="primary-mysql",dialect="mysql",state="total"} 8\n'));
      assert.ok(text.includes('nulweld_orm_pool_connections{datasource="primary-mysql",dialect="mysql",state="active"} 3\n'));
      assert.ok(text.includes('nulweld_orm_pool_connections{datasource="primary-mysql",dialect="mysql",state="idle"} 5\n'));
      assert.ok(text.includes('nulweld_orm_pool_connections{datasource="primary-mysql",dialect="mysql",state="waiting"} 1\n'));
      assert.ok(text.includes('nulweld_orm_pool_connections{datasource="analytics-pg",dialect="postgres",state="total"} 10\n'));
      assert.ok(text.includes('nulweld_orm_pool_connections{datasource="analytics-pg",dialect="postgres",state="active"} 4\n'));
      assert.ok(text.includes('nulweld_orm_pool_connections{datasource="analytics-pg",dialect="postgres",state="idle"} 6\n'));
      assert.ok(text.includes('nulweld_orm_pool_connections{datasource="analytics-pg",dialect="postgres",state="waiting"} 2\n'));

      // Unregistering a DataSource drops its pool series on subsequent scrape
      unregisterPg();
      const textAfterUnreg = metricsService.render();
      assert.equal(textAfterUnreg.includes('analytics-pg'), false);
      assert.ok(textAfterUnreg.includes('primary-mysql'));
    } finally {
      await app.close();
      await dataSource.destroy();
    }
  });

  // ==========================================================================
  // 4. Live HTTP Flood Cardinality Cap & Auto-Discovery via OrmModule
  // ==========================================================================
  it('bounds live HTTP high-cardinality paths into __overflow__ and auto-discovers OrmModule DataSource', async () => {
    const app = await createServer(
      defineModule({
        name: 'CardinalityAndOrmAutoApp',
        imports: [
          OrmModule.forRoot({ type: 'sqlite', database: ':memory:' }),
          MetricsModule.forRoot({
            path: '/internal/metrics',
            prefix: 'svc_',
            collectDefaultMetrics: false,
            maxSeriesPerMetric: 4,
            normalizePath: (p) => p,
          }),
        ],
      }),
      { accessLog: false, shutdownHooks: false, logger: { level: 'silent' } }
    );

    try {
      const svc = app.get(MetricsService);
      assert.equal(svc.isEventLoopMonitorEnabled, false);

      // Hit 20 distinct 404 attacker URLs
      for (let i = 0; i < 20; i++) {
        const res = await app.fetch(`/probe/random-id-${i}`);
        assert.equal(res.status, 404);
      }

      assert.equal(svc.httpRequestsTotal.seriesCount, 5); // 4 tracked + 1 __overflow__
      assert.equal(svc.httpRequestsTotal.overflowCount, 16);

      const scrape = await app.fetch('/internal/metrics');
      assert.equal(scrape.status, 200);
      const body = await scrape.text();
      assert.ok(body.includes('svc_http_requests_total{method="__overflow__",path="__overflow__",status="__overflow__"} 16\n'));
      assert.equal(body.includes('process_resident_memory_bytes'), false);
      // Auto-discovered default OrmModule DataSource
      assert.ok(body.includes('svc_orm_datasource_up{datasource="default",dialect="sqlite"} 1\n'));
    } finally {
      await app.close();
    }
  });

  // ==========================================================================
  // 4b. H-2 Regression: Route-Template Labels & 404 Flood Protection
  // ==========================================================================
  it('H-2: records matched route templates (no path-param leakage) and collapses 500+ 404 floods to __unmatched__ without blinding legitimate routes', async () => {
    const OrdersController = defineController('/orders', {
      setup() {
        return {
          getOne: route.get('/:id', (ctx) => ({ id: ctx.params.id })),
        };
      },
    });
    const HealthController = defineController('/health', {
      setup() {
        return {
          check: route.get('/', () => ({ ok: true })),
        };
      },
    });

    const app = await createServer(
      defineModule({
        name: 'H2MetricsCardinalityApp',
        imports: [
          MetricsModule.forRoot({
            prefix: 'h2_',
            collectDefaultMetrics: false,
            public: true,
            maxSeriesPerMetric: 500,
          }),
        ],
        controllers: [OrdersController, HealthController],
      }),
      { accessLog: false, shutdownHooks: false, logger: { level: 'silent' } }
    );

    try {
      const svc = app.get(MetricsService);

      // (a) Parameterized route must record route template `/orders/:id`, NEVER raw secret param
      const rOrder1 = await app.fetch('/orders/secret-42');
      assert.equal(rOrder1.status, 200);
      const rOrder2 = await app.fetch('/orders/pii-token-999');
      assert.equal(rOrder2.status, 200);

      // (b) Flood 550 distinct unauthenticated 404 paths (> default maxSeriesPerMetric 500)
      for (let i = 0; i < 550; i++) {
        const res = await app.fetch(`/unauth-probe/random-404-${i}`);
        assert.equal(res.status, 404);
      }

      // Subsequent legitimate route AFTER 550-request 404 flood must still be tracked cleanly (not blinded into __overflow__)
      const rHealth = await app.fetch('/health');
      assert.equal(rHealth.status, 200);

      assert.equal(svc.httpRequestsTotal.overflowCount, 0, '404 flood must collapse to __unmatched__ with 0 overflow');
      assert.equal(svc.httpRequestDurationSeconds.overflowCount, 0);

      const scrape = await app.fetch('/metrics');
      assert.equal(scrape.status, 200);
      const body = await scrape.text();

      assert.ok(body.includes('h2_http_requests_total{method="GET",path="/orders/:id",status="200"} 2\n'));
      assert.ok(body.includes('h2_http_request_duration_seconds_count{method="GET",path="/orders/:id"} 2\n'));
      assert.ok(body.includes('h2_http_requests_total{method="GET",path="__unmatched__",status="404"} 550\n'));
      assert.ok(body.includes('h2_http_request_duration_seconds_count{method="GET",path="__unmatched__"} 550\n'));
      assert.ok(body.includes('h2_http_requests_total{method="GET",path="/health",status="200"} 1\n'));
      assert.equal(body.includes('secret-42'), false, 'raw path parameter must never leak into Prometheus labels');
      assert.equal(body.includes('pii-token-999'), false, 'raw path parameter must never leak into Prometheus labels');
      assert.equal(body.includes('random-404-'), false, 'unmatched 404 URLs must never leak into Prometheus labels');
      assert.equal(body.includes('__overflow__'), false, '404 flood must never trigger __overflow__');
    } finally {
      await app.close();
    }

    // (c) Throwing or empty-returning normalizePath must fall back to safe route-based label, not raw attacker path
    const throwingNormApp = await createServer(
      defineModule({
        name: 'H2MetricsThrowingNormApp',
        imports: [
          MetricsModule.forRoot({
            prefix: 'h2t_',
            collectDefaultMetrics: false,
            public: true,
            normalizePath(p) {
              if (p.includes('throw')) throw new Error('boom');
              return '';
            },
          }),
        ],
        controllers: [OrdersController],
      }),
      { accessLog: false, shutdownHooks: false, logger: { level: 'silent' } }
    );

    try {
      assert.equal((await throwingNormApp.fetch('/orders/secret-throw')).status, 200);
      assert.equal((await throwingNormApp.fetch('/orders/secret-empty')).status, 200);
      assert.equal((await throwingNormApp.fetch('/attacker-throw-404')).status, 404);
      assert.equal((await throwingNormApp.fetch('/attacker-empty-404')).status, 404);
      const normBody = throwingNormApp.get(MetricsService).render();
      assert.ok(normBody.includes('h2t_http_requests_total{method="GET",path="/orders/:id",status="200"} 2\n'));
      assert.ok(normBody.includes('h2t_http_requests_total{method="GET",path="__unmatched__",status="404"} 2\n'));
      assert.equal(normBody.includes('secret-throw'), false);
      assert.equal(normBody.includes('attacker-throw-404'), false);
    } finally {
      await throwingNormApp.close();
    }
  });

  // ==========================================================================
  // 5. Security-by-Default: Guard & RBAC Protection on /metrics
  // ==========================================================================
  it('enforces security-by-default guards, RBAC, and global AuthGuard unless public: true is explicitly opted in', async () => {
    const JWT_SECRET = 'metrics-rbac-jwt-secret-0123456789abcdef';

    // A. Explicit route guards (AuthGuard + RequireRoles('OPS')) without public: true -> enforced (HealthModule H-8 parity)
    const guardedApp = await createServer(
      defineModule({
        name: 'GuardedMetricsMod',
        imports: [
          AuthModule.forRoot({ jwt: { secret: JWT_SECRET } }),
          MetricsModule.forRoot({
            guards: [AuthGuard, RequireRoles('OPS')],
            collectDefaultMetrics: false,
          }),
        ],
      }),
      { accessLog: false, shutdownHooks: false, logger: { level: 'silent' } }
    );

    // B. No route guards + global AuthGuard + public omitted -> fail-CLOSED (401 without token!)
    const globalGuardDefaultApp = await createServer(
      defineModule({
        name: 'GlobalGuardMetricsMod',
        imports: [
          AuthModule.forRoot({ jwt: { secret: JWT_SECRET } }),
          MetricsModule.forRoot({ collectDefaultMetrics: false }),
        ],
      }),
      { accessLog: false, shutdownHooks: false, logger: { level: 'silent' } }
    );
    globalGuardDefaultApp.useGlobalGuards(AuthGuard);

    // C. Global AuthGuard + explicit public: true -> allowed (200)
    const globalGuardPublicApp = await createServer(
      defineModule({
        name: 'GlobalGuardPublicMetricsMod',
        imports: [
          AuthModule.forRoot({ jwt: { secret: JWT_SECRET } }),
          MetricsModule.forRoot({ public: true, collectDefaultMetrics: false }),
        ],
      }),
      { accessLog: false, shutdownHooks: false, logger: { level: 'silent' } }
    );
    globalGuardPublicApp.useGlobalGuards(AuthGuard);

    // D. Explicit guards + explicit public: true -> explicit public override honored (200)
    const explicitPublicOverrideApp = await createServer(
      defineModule({
        name: 'ExplicitPublicOverrideMetricsMod',
        imports: [
          AuthModule.forRoot({ jwt: { secret: JWT_SECRET } }),
          MetricsModule.forRoot({ guards: [AuthGuard], public: true, collectDefaultMetrics: false }),
        ],
      }),
      { accessLog: false, shutdownHooks: false, logger: { level: 'silent' } }
    );

    // E. No guards & no global guards -> accessible out of the box (200)
    const unguardedApp = await createServer(
      defineModule({
        name: 'UnguardedMetricsMod',
        imports: [MetricsModule.forRoot({ collectDefaultMetrics: false })],
      }),
      { accessLog: false, shutdownHooks: false, logger: { level: 'silent' } }
    );

    try {
      const jwt = guardedApp.get(JwtService);
      const userToken = jwt.sign({ sub: 'u1', roles: ['USER'] });
      const opsToken = jwt.sign({ sub: 'u2', roles: ['OPS'] });

      // A. Guarded with AuthGuard + RequireRoles('OPS')
      assert.equal((await guardedApp.fetch('/metrics')).status, 401);
      assert.equal(
        (await guardedApp.fetch('/metrics', { headers: { authorization: `Bearer ${userToken}` } })).status,
        403
      );
      const okGuarded = await guardedApp.fetch('/metrics', { headers: { authorization: `Bearer ${opsToken}` } });
      assert.equal(okGuarded.status, 200);
      assert.equal(okGuarded.headers.get('content-type'), PROMETHEUS_CONTENT_TYPE);

      // B. Global AuthGuard + omitted public -> fail-closed 401, valid token -> 200
      assert.equal((await globalGuardDefaultApp.fetch('/metrics')).status, 401);
      assert.equal(
        (await globalGuardDefaultApp.fetch('/metrics', { headers: { authorization: `Bearer ${userToken}` } })).status,
        200
      );

      // C. Global AuthGuard + public: true -> 200 without token
      assert.equal((await globalGuardPublicApp.fetch('/metrics')).status, 200);

      // D. Explicit guards + public: true -> 200 without token
      assert.equal((await explicitPublicOverrideApp.fetch('/metrics')).status, 200);

      // E. No guards at all -> 200
      assert.equal((await unguardedApp.fetch('/metrics')).status, 200);
    } finally {
      await guardedApp.close();
      await globalGuardDefaultApp.close();
      await globalGuardPublicApp.close();
      await explicitPublicOverrideApp.close();
      await unguardedApp.close();
    }
  });

  // ==========================================================================
  // 6. OpenTelemetry Duck-Typed Bridge + Disposal
  // ==========================================================================
  it('bridges diagnostics_channel events to duck-typed OpenTelemetry Tracer & Meter and disposes cleanly', () => {
    const spans = [];
    const counterAdds = [];
    const histRecords = [];

    const mockTracer = {
      startSpan(name, opts) {
        const spanRecord = {
          name,
          kind: opts?.kind,
          startTime: opts?.startTime,
          attributes: { ...(opts?.attributes || {}) },
          exceptions: [],
          status: null,
          endedAt: null,
        };
        spans.push(spanRecord);
        return {
          recordException(err) {
            spanRecord.exceptions.push(err);
          },
          setStatus(st) {
            spanRecord.status = st;
          },
          end(endTime) {
            spanRecord.endedAt = endTime;
          },
        };
      },
    };

    const mockMeter = {
      createCounter(name, opts) {
        return {
          add(value, attributes) {
            counterAdds.push({ name, unit: opts?.unit, value, attributes });
          },
        };
      },
      createHistogram(name, opts) {
        return {
          record(value, attributes) {
            histRecords.push({ name, unit: opts?.unit, value, attributes });
          },
        };
      },
    };

    const httpCh = diagnostics_channel.channel('nulweld:http:request');
    const ormCh = diagnostics_channel.channel('nulweld:orm:query');
    const wsCh = diagnostics_channel.channel('nulweld:ws:message');

    assert.equal(httpCh.hasSubscribers, false);
    assert.equal(ormCh.hasSubscribers, false);
    assert.equal(wsCh.hasSubscribers, false);

    const dbErr = new Error('deadlock detected');

    {
      using bridge = createOpenTelemetryBridge({ tracer: mockTracer, meter: mockMeter });
      assert.equal(bridge.closed, false);
      assert.equal(httpCh.hasSubscribers, true);
      assert.equal(ormCh.hasSubscribers, true);
      assert.equal(wsCh.hasSubscribers, true);

      // Publish HTTP 200 and HTTP 503
      httpCh.publish({
        method: 'POST',
        pathname: '/orders',
        status: 201,
        durationMs: 12.5,
        requestId: 'req-1',
        traceId: 'trace-1',
      });
      httpCh.publish({
        method: 'GET',
        pathname: '/boom',
        status: 503,
        durationMs: 4.2,
        requestId: 'req-2',
      });

      // Publish ORM ok + error (raw SQL must NOT leak by default)
      ormCh.publish({
        sql: 'SELECT * FROM secrets WHERE token = ?',
        params: ['super-secret'],
        durationMs: 3.5,
        dialect: 'mysql',
        rowCount: 1,
        entity: 'Order',
        operation: 'findOne',
        inTransaction: true,
      });
      ormCh.publish({
        sql: 'UPDATE orders SET status = ?',
        params: ['paid'],
        durationMs: 8.0,
        dialect: 'mysql',
        entity: 'Order',
        operation: 'update',
        error: dbErr,
      });

      // Publish WS message
      wsCh.publish({
        gateway: 'LiveGw',
        path: '/ws/live',
        clientId: 'client-123',
        isBinary: true,
        bytes: 64,
      });
    } // [Symbol.dispose]() runs automatically here!

    // Verify zero leaked diagnostics_channel subscribers after disposal
    assert.equal(httpCh.hasSubscribers, false);
    assert.equal(ormCh.hasSubscribers, false);
    assert.equal(wsCh.hasSubscribers, false);

    // Publish after dispose -> ignored
    httpCh.publish({ method: 'GET', pathname: '/ignored', status: 200, durationMs: 1 });
    assert.equal(spans.length, 5);

    // Verify HTTP spans
    assert.equal(spans[0].name, 'POST /orders');
    assert.equal(spans[0].kind, 1); // SERVER
    assert.equal(spans[0].attributes['http.request.method'], 'POST');
    assert.equal(spans[0].attributes['url.path'], '/orders');
    assert.equal(spans[0].attributes['http.response.status_code'], 201);
    assert.equal(spans[0].attributes['nulweld.request_id'], 'req-1');
    assert.equal(spans[0].attributes['nulweld.trace_id'], 'trace-1');
    assert.equal(spans[0].status, null);
    assert.ok(spans[0].endedAt >= spans[0].startTime);

    assert.equal(spans[1].name, 'GET /boom');
    assert.deepEqual(spans[1].status, { code: 2, message: 'HTTP 503' });

    // Verify ORM spans (ok & error, no SQL leakage by default)
    assert.equal(spans[2].name, 'db.mysql.findOne');
    assert.equal(spans[2].kind, 2); // CLIENT
    assert.equal(spans[2].attributes['db.system'], 'mysql');
    assert.equal(spans[2].attributes['db.collection.name'], 'Order');
    assert.equal(spans[2].attributes['db.in_transaction'], true);
    assert.equal(spans[2].attributes['db.query.text'], undefined);

    assert.equal(spans[3].name, 'db.mysql.update');
    assert.equal(spans[3].exceptions.length, 1);
    assert.strictEqual(spans[3].exceptions[0], dbErr);
    assert.deepEqual(spans[3].status, { code: 2, message: 'deadlock detected' });

    // Verify WS span
    assert.equal(spans[4].name, 'ws.message /ws/live');
    assert.equal(spans[4].kind, 4); // CONSUMER
    assert.equal(spans[4].attributes['messaging.system'], 'websocket');
    assert.equal(spans[4].attributes['messaging.message.body.size'], 64);
    assert.equal(spans[4].attributes['nulweld.ws.is_binary'], true);

    // Verify Meter calls
    assert.ok(counterAdds.some((c) => c.name === 'http.server.requests' && c.value === 1));
    assert.ok(counterAdds.some((c) => c.name === 'db.client.operations' && c.attributes['db.system'] === 'mysql'));
    assert.ok(counterAdds.some((c) => c.name === 'ws.server.messages' && c.value === 1));
    assert.ok(counterAdds.some((c) => c.name === 'ws.server.message.bytes' && c.value === 64));
    assert.ok(histRecords.some((h) => h.name === 'http.server.request.duration' && Math.abs(h.value - 0.0125) < 1e-6));
    assert.ok(histRecords.some((h) => h.name === 'db.client.operation.duration' && Math.abs(h.value - 0.0035) < 1e-6));

    // Verify channel filtering + startActiveSpan fallback + error isolation
    const activeSpans = [];
    const caughtErrors = [];
    const filteredBridge = createOpenTelemetryBridge({
      channels: ['nulweld:http:request'],
      tracer: {
        startActiveSpan(name, opts, fn) {
          activeSpans.push({ name, opts });
          fn({ end() {} });
          throw new Error('tracer boom');
        },
      },
      onError(err, ch) {
        caughtErrors.push({ err, ch });
      },
    });
    assert.equal(httpCh.hasSubscribers, true);
    assert.equal(ormCh.hasSubscribers, false);
    assert.equal(wsCh.hasSubscribers, false);

    assert.doesNotThrow(() => {
      httpCh.publish({ method: 'GET', pathname: '/active', status: 200, durationMs: 2 });
    });
    assert.equal(activeSpans.length, 1);
    assert.equal(activeSpans[0].name, 'GET /active');
    assert.equal(caughtErrors.length, 1);
    assert.equal(caughtErrors[0].ch, 'nulweld:http:request');

    filteredBridge.close();
    filteredBridge.close(); // idempotent
    assert.equal(filteredBridge.closed, true);
    assert.equal(httpCh.hasSubscribers, false);
  });

  // ==========================================================================
  // 7. Clean onModuleDestroy() Listener & EventLoop Monitor Teardown
  // ==========================================================================
  it('unsubscribes all diagnostics_channel listeners and disables monitorEventLoopDelay on app.close() / onModuleDestroy()', async () => {
    const httpCh = diagnostics_channel.channel('nulweld:http:request');
    const ormCh = diagnostics_channel.channel('nulweld:orm:query');
    const wsCh = diagnostics_channel.channel('nulweld:ws:message');

    assert.equal(httpCh.hasSubscribers, false);
    assert.equal(ormCh.hasSubscribers, false);
    assert.equal(wsCh.hasSubscribers, false);

    const app = await createServer(
      defineModule({
        name: 'CleanupMetricsApp',
        imports: [MetricsModule.forRoot({ collectDefaultMetrics: true, collectDiagnostics: true })],
      }),
      { accessLog: false, shutdownHooks: false, logger: { level: 'silent' } }
    );

    const metricsService = app.get(MetricsService);
    assert.equal(metricsService.isClosed, false);
    assert.equal(metricsService.isEventLoopMonitorEnabled, true);
    assert.equal(httpCh.hasSubscribers, true);
    assert.equal(ormCh.hasSubscribers, true);
    assert.equal(wsCh.hasSubscribers, true);

    await app.close();

    // Zero leaked listeners or active perf_hooks monitor
    assert.equal(metricsService.isClosed, true);
    assert.equal(metricsService.isEventLoopMonitorEnabled, false);
    assert.equal(httpCh.hasSubscribers, false);
    assert.equal(ormCh.hasSubscribers, false);
    assert.equal(wsCh.hasSubscribers, false);

    // Subsequent events do not mutate closed counters
    const beforeCount = metricsService.httpRequestsTotal.get({ method: 'GET', path: '/after-close', status: '200' });
    httpCh.publish({ method: 'GET', pathname: '/after-close', status: 200, durationMs: 1 });
    assert.equal(
      metricsService.httpRequestsTotal.get({ method: 'GET', path: '/after-close', status: '200' }),
      beforeCount
    );
  });
});
