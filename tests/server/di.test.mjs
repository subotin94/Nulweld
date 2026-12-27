import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import diagnostics_channel from 'node:diagnostics_channel';
import {
  ASYNC_DISPOSE,
  CircularDependencyError,
  DiEncapsulationError,
  Injectable,
  Logger,
  ModuleRef,
  RequestContext,
  Scope,
  createServer,
  createToken,
  defineController,
  defineModule,
  defineService,
  forwardRef,
  inject,
  route,
  INJECT_META,
  PARAM_TYPES_META,
} from '../../packages/server/index.js';
import { createTestingModule } from '../../packages/server/testing.js';

describe('@nulweld/server DI Container & Module System', () => {
  it('resolves inject() in class fields, static inject, useValue, useClass, useFactory, useExisting, and defineService', async () => {
    const CONFIG_TOKEN = createToken('CONFIG');
    const ALIAS_TOKEN = createToken('ALIAS');
    const GREETER_TOKEN = createToken('GREETER');

    class RepoA {
      prefix = inject(CONFIG_TOKEN).prefix;
      missing = inject(createToken('OPTIONAL_MISSING'), { optional: true }) ?? 'fallback';
      format(name) {
        return `${this.prefix}:${name}:${this.missing}`;
      }
    }

    class ServiceStaticInject {
      static inject = [RepoA];
      constructor(repo) {
        this.repo = repo;
      }
      greet(name) {
        return this.repo.format(name);
      }
    }

    const DynamicService = defineService({
      name: 'DynamicService',
      setup() {
        const svc = inject(ServiceStaticInject);
        return {
          hello(name) {
            return `dyn(${svc.greet(name)})`;
          },
        };
      },
    });

    const AppModule = defineModule({
      name: 'AppModule',
      providers: [
        { provide: CONFIG_TOKEN, useValue: { prefix: 'SRV' } },
        RepoA,
        { provide: ServiceStaticInject, useClass: ServiceStaticInject },
        { provide: ALIAS_TOKEN, useExisting: ServiceStaticInject },
        {
          provide: GREETER_TOKEN,
          inject: [ALIAS_TOKEN],
          useFactory: async (svc) => {
            await Promise.resolve();
            return { say: (x) => `async:${svc.greet(x)}` };
          },
        },
        DynamicService,
      ],
    });

    const app = await createServer(AppModule);
    try {
      const greeter = app.get(GREETER_TOKEN);
      const dyn = app.get(DynamicService.provide);
      assert.equal(greeter.say('world'), 'async:SRV:world:fallback');
      assert.equal(dyn.hello('resolve'), 'dyn(SRV:resolve:fallback)');
    } finally {
      await app[ASYNC_DISPOSE]();
    }
  });

  it('enforces strict module encapsulation and provides actionable diagnostics', async () => {
    class SecretService {
      secret() {
        return 'top-secret';
      }
    }
    class PublicService {
      value() {
        return 'public';
      }
    }

    const InternalModule = defineModule({
      name: 'InternalModule',
      providers: [SecretService, PublicService],
      exports: [PublicService], // SecretService intentionally NOT exported
    });

    class ViolatingConsumer {
      secret = inject(SecretService);
    }

    const BadAppModule = defineModule({
      name: 'BadAppModule',
      imports: [InternalModule],
      providers: [ViolatingConsumer],
    });

    await assert.rejects(
      () => createServer(BadAppModule),
      (err) => {
        assert.ok(err instanceof DiEncapsulationError);
        assert.match(err.message, /BadAppModule/);
        assert.match(err.message, /SecretService/);
        assert.match(err.message, /InternalModule/);
        return true;
      }
    );

    // Valid consumer injecting exported PublicService succeeds
    class GoodConsumer {
      pub = inject(PublicService);
    }
    const GoodAppModule = defineModule({
      name: 'GoodAppModule',
      imports: [InternalModule],
      providers: [GoodConsumer],
    });
    const app = await createServer(GoodAppModule);
    assert.equal(app.get(GoodConsumer).pub.value(), 'public');
    await app.close();
  });

  it('supports global modules and transitive module re-exports', async () => {
    class GlobalClock {
      now() {
        return 12345;
      }
    }
    const GlobalModule = defineModule({
      name: 'GlobalModule',
      global: true,
      providers: [GlobalClock],
      exports: [GlobalClock],
    });

    class LeafHelper {
      tag = 'leaf';
    }
    const LeafModule = defineModule({
      name: 'LeafModule',
      providers: [LeafHelper],
      exports: [LeafHelper],
    });
    const ReExportModule = defineModule({
      name: 'ReExportModule',
      imports: [LeafModule],
      exports: [LeafModule],
    });

    class FeatureService {
      clock = inject(GlobalClock);
      leaf = inject(LeafHelper);
    }
    const FeatureModule = defineModule({
      name: 'FeatureModule',
      imports: [ReExportModule],
      providers: [FeatureService],
      exports: [FeatureService],
    });

    const AppModule = defineModule({
      name: 'AppModule',
      imports: [GlobalModule, FeatureModule],
    });

    const app = await createServer(AppModule);
    const feat = app.get(FeatureService);
    assert.equal(feat.clock.now(), 12345);
    assert.equal(feat.leaf.tag, 'leaf');
    await app.close();
  });

  it('detects non-deferred circular dependencies and resolves forwardRef circular dependencies', async () => {
    // 1. Non-deferred cycle fails fast with CircularDependencyError
    class CycleA {
      b = inject(CycleB);
    }
    class CycleB {
      a = inject(CycleA);
    }
    const BadCycleMod = defineModule({
      name: 'BadCycleMod',
      providers: [CycleA, CycleB],
    });
    await assert.rejects(
      () => createServer(BadCycleMod),
      (err) => {
        assert.ok(err instanceof CircularDependencyError);
        assert.match(err.message, /CycleA -> CycleB -> CycleA/);
        return true;
      }
    );

    // 2. Deferred cycle via forwardRef works cleanly
    class GoodA {
      b = inject(forwardRef(() => GoodB));
      name() {
        return 'A';
      }
      callB() {
        return this.b.name();
      }
    }
    class GoodB {
      a = inject(forwardRef(() => GoodA));
      name() {
        return 'B';
      }
      callA() {
        return this.a.name();
      }
    }
    const GoodCycleMod = defineModule({
      name: 'GoodCycleMod',
      providers: [GoodA, GoodB],
    });
    const app = await createServer(GoodCycleMod);
    assert.equal(app.get(GoodA).callB(), 'B');
    assert.equal(app.get(GoodB).callA(), 'A');
    await app.close();
  });

  it('handles SINGLETON, TRANSIENT, and REQUEST scopes + AsyncLocalStorage RequestContext isolation', async () => {
    let transientCounter = 0;
    let requestCounter = 0;

    class TransientCounter {
      id = ++transientCounter;
    }
    Injectable(TransientCounter, { scope: Scope.TRANSIENT });

    class RequestScopedTracker {
      id = ++requestCounter;
      reqCtx = inject(RequestContext);
    }
    Injectable(RequestScopedTracker, { scope: Scope.REQUEST });

    class SingletonService {
      reqCtx = inject(RequestContext);
      moduleRef = inject(ModuleRef);

      async inspect() {
        const t1 = await this.moduleRef.resolve(TransientCounter);
        const t2 = await this.moduleRef.resolve(TransientCounter);
        const r1 = await this.moduleRef.resolve(RequestScopedTracker);
        // Simulate async I/O interleaving across concurrent requests
        await new Promise((r) => setTimeout(r, 10));
        const r2 = await this.moduleRef.resolve(RequestScopedTracker);
        return {
          requestId: this.reqCtx.requestId,
          transientDistinct: t1.id !== t2.id,
          requestSameWithinReq: r1.id === r2.id,
          requestTrackerId: r1.id,
        };
      }
    }

    const ScopeController = defineController('/scope', {
      setup() {
        const svc = inject(SingletonService);
        return {
          check: route.get('/', () => svc.inspect()),
        };
      },
    });

    const AppModule = defineModule({
      name: 'ScopeModule',
      controllers: [ScopeController],
      providers: [TransientCounter, RequestScopedTracker, SingletonService],
    });

    const app = await createServer(AppModule);
    try {
      const [res1, res2] = await Promise.all([
        app.fetch('/scope', { headers: { 'x-request-id': 'req-alpha' } }),
        app.fetch('/scope', { headers: { 'x-request-id': 'req-beta' } }),
      ]);
      const data1 = await res1.json();
      const data2 = await res2.json();

      assert.equal(data1.requestId, 'req-alpha');
      assert.equal(data2.requestId, 'req-beta');
      assert.equal(data1.transientDistinct, true);
      assert.equal(data1.requestSameWithinReq, true);
      assert.equal(data2.requestSameWithinReq, true);
      assert.notEqual(data1.requestTrackerId, data2.requestTrackerId);
    } finally {
      await app.close();
    }
  });

  it('executes full lifecycle hooks in topological init order and reverse topological destroy order', async () => {
    const events = [];

    class LeafDb {
      onModuleInit() { events.push('init:LeafDb'); }
      onApplicationBootstrap() { events.push('boot:LeafDb'); }
      beforeApplicationShutdown(sig) { events.push(`beforeShutdown:LeafDb:${sig}`); }
      onModuleDestroy() { events.push('destroy:LeafDb'); }
    }
    const LeafMod = defineModule({
      name: 'LeafMod',
      providers: [LeafDb],
      exports: [LeafDb],
    });

    class RootSvc {
      db = inject(LeafDb);
      onModuleInit() { events.push('init:RootSvc'); }
      onApplicationBootstrap() { events.push('boot:RootSvc'); }
      beforeApplicationShutdown(sig) { events.push(`beforeShutdown:RootSvc:${sig}`); }
      onModuleDestroy() { events.push('destroy:RootSvc'); }
    }
    const RootMod = defineModule({
      name: 'RootMod',
      imports: [LeafMod],
      providers: [RootSvc],
    });

    const app = await createServer(RootMod);
    await app.close('SIGTERM');

    assert.deepEqual(events, [
      'init:LeafDb',
      'init:RootSvc',
      'boot:LeafDb',
      'boot:RootSvc',
      'beforeShutdown:RootSvc:SIGTERM',
      'beforeShutdown:LeafDb:SIGTERM',
      'destroy:RootSvc',
      'destroy:LeafDb',
    ]);
  });

  it('supports symbol-based constructor/property DI metadata, getModuleGraph(), diagnostics_channel, and TestingModule overrides', async () => {
    const TOKEN = createToken('MSG_TOKEN');
    class DepService {
      val = 'real-dep';
    }
    class DecoratedStyleService {
      constructor(dep, msg, opt) {
        this.dep = dep;
        this.msg = msg;
        this.opt = opt;
      }
    }
    DecoratedStyleService[PARAM_TYPES_META] = [DepService, undefined, undefined];
    DecoratedStyleService[INJECT_META] = {
      params: {
        1: { token: TOKEN },
        2: { token: createToken('ABSENT'), optional: true },
      },
      properties: {
        injectedProp: { token: TOKEN },
      },
    };

    const diEvents = [];
    const onDi = (ev) => diEvents.push(ev);
    diagnostics_channel.subscribe('nulweld:di:resolve', onDi);

    const mod = await createTestingModule({
      name: 'GraphTestModule',
      providers: [
        DepService,
        { provide: TOKEN, useValue: 'hello-real' },
        DecoratedStyleService,
      ],
    })
      .overrideProvider(TOKEN)
      .useValue('hello-mocked')
      .compile();

    diagnostics_channel.unsubscribe('nulweld:di:resolve', onDi);

    try {
      const svc = mod.get(DecoratedStyleService);
      assert.equal(svc.dep.val, 'real-dep');
      assert.equal(svc.msg, 'hello-mocked');
      assert.equal(svc.opt, undefined);
      assert.equal(svc.injectedProp, 'hello-mocked');

      const graph = mod.getModuleGraph();
      assert.equal(graph.rootModule, 'GraphTestModule');
      const testModNode = graph.modules.find((m) => m.name === 'GraphTestModule');
      assert.ok(testModNode);
      assert.ok(testModNode.providers.some((p) => p.token === 'DecoratedStyleService'));
      assert.ok(diEvents.length > 0);
    } finally {
      await mod[ASYNC_DISPOSE]();
    }
  });

  it('re-exports imported DynamicModules by module class/descriptor and resolves concurrent mutual forwardRef without deadlocking', async () => {
    // 1. DynamicModule re-export by base module class (`imports: [FeatureModule.forRoot(...)], exports: [FeatureModule]`)
    const FEATURE_TOKEN = createToken('FEATURE_DYN_TOK');
    class FeatureModule {
      static forRoot(val) {
        return {
          module: FeatureModule,
          providers: [{ provide: FEATURE_TOKEN, useValue: val }],
          exports: [FEATURE_TOKEN],
        };
      }
    }
    const WrapperModule = defineModule({
      name: 'WrapperModule',
      imports: [FeatureModule.forRoot('from-dynamic-reexport')],
      exports: [FeatureModule],
    });

    class ConsumerSvc {
      val = inject(FEATURE_TOKEN);
    }
    const RootReExportMod = defineModule({
      name: 'RootReExportMod',
      imports: [WrapperModule],
      providers: [ConsumerSvc],
    });
    const reApp = await createServer(RootReExportMod, { accessLog: false });
    try {
      assert.equal(reApp.get(ConsumerSvc).val, 'from-dynamic-reexport');
    } finally {
      await reApp.close();
    }

    // 2. Concurrent top-level `resolveAsync` mutual `forwardRef` resolves cleanly without deadlocking (single instantiation!)
    const SLOW_DEP = createToken('CONC_SLOW_DEP');
    const TOK_A = createToken('CONC_FWD_A');
    const TOK_B = createToken('CONC_FWD_B');
    let countA = 0;
    let countB = 0;

    const ConcMod = defineModule({
      name: 'ConcurrentForwardRefMod',
      providers: [
        {
          provide: SLOW_DEP,
          useFactory: async () => {
            await new Promise((r) => setTimeout(r, 15));
            return 'slow-ready';
          },
        },
        {
          provide: TOK_A,
          inject: [SLOW_DEP, forwardRef(() => TOK_B)],
          useFactory: async (slow, b) => {
            countA += 1;
            return { name: 'A', slow, peer: b, peerName: () => b.name };
          },
        },
        {
          provide: TOK_B,
          inject: [SLOW_DEP, forwardRef(() => TOK_A)],
          useFactory: async (slow, a) => {
            countB += 1;
            return { name: 'B', slow, peer: a, peerName: () => a.name };
          },
        },
      ],
    });

    const concApp = await createServer(ConcMod, { autoInit: false, accessLog: false });
    try {
      await concApp.container._registerModuleRecursive(ConcMod);
      concApp.container.rootModule = concApp.container.modules[0];
      concApp.container._linkModuleImportsAndExports();
      const [instA, instB] = await Promise.all([
        concApp.resolve(TOK_A),
        concApp.resolve(TOK_B),
      ]);
      assert.equal(countA, 1, 'Service A must be instantiated exactly once');
      assert.equal(countB, 1, 'Service B must be instantiated exactly once');
      assert.equal(instA.name, 'A');
      assert.equal(instB.name, 'B');
      assert.equal(instA.peerName(), 'B');
      assert.equal(instB.peerName(), 'A');
    } finally {
      await concApp.close();
    }
  });
});
