import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { s } from '../../packages/schema/index.js';
import {
  DataSource,
  EntityManager,
  col,
  defineEntity,
  eq,
  getRepositoryToken,
} from '../../packages/orm/index.js';
import {
  ASYNC_DISPOSE,
  AuthGuard,
  AuthModule,
  ConfigModule,
  ConfigService,
  HealthModule,
  JwtService,
  NotFoundException,
  OrmModule,
  RequestContext,
  RequirePermissions,
  createServer,
  defineController,
  defineModule,
  inject,
  route,
} from '../../packages/server/index.js';

describe('@nulweld/server + @nulweld/orm + @nulweld/schema Full Integration', () => {
  const CustomerEntity = defineEntity({
    name: 'Customer',
    table: 'customers',
    columns: {
      id: col.uuid().primaryKey().generated('uuidv7'),
      name: col.varchar(120).notNull(),
      email: col.varchar(160).notNull().unique(),
      createdAt: col.createdAt(),
    },
  });

  const OrderEntity = defineEntity({
    name: 'Order',
    table: 'orders',
    columns: {
      id: col.uuid().primaryKey().generated('uuidv7'),
      tenantId: col.varchar(64).notNull(),
      orderNumber: col.varchar(64).notNull(),
      status: col.enum(['draft', 'confirmed', 'shipped']).default('draft'),
      notes: col.text().nullable(),
      version: col.version(),
      createdAt: col.createdAt(),
      updatedAt: col.updatedAt(),
      deletedAt: col.deletedAt(),
    },
    relations: (r) => ({
      customer: r.manyToOne(() => CustomerEntity, { foreignKey: 'customerId', onDelete: 'RESTRICT' }),
    }),
  });

  it('wires OrmModule.forRoot + OrmModule.forFeature + Auth + Schema validation + Transactions + OptimisticLock 409 + Graceful destroy', async () => {
    const CreateOrderSchema = OrderEntity.toSchema()
      .pick(['orderNumber', 'notes'])
      .extend({ customerId: s.string().uuid() });

    class OrdersService {
      ordersRepo = inject(getRepositoryToken(OrderEntity));
      customersRepo = inject(getRepositoryToken(CustomerEntity));
      dataSource = inject(DataSource);
      manager = inject(EntityManager);
      reqCtx = inject(RequestContext);

      async createCustomer(name, email) {
        return this.customersRepo.save({ name, email });
      }

      async createOrder(dto) {
        return this.dataSource.transaction(async () => {
          const tenantId = this.reqCtx.tenantId || 'default-tenant';
          return this.ordersRepo.save({
            tenantId,
            orderNumber: dto.orderNumber,
            customerId: dto.customerId,
            notes: dto.notes ?? null,
          });
        });
      }

      async list() {
        return this.ordersRepo.find({ relations: { customer: true } });
      }

      async findOne(id) {
        const order = await this.ordersRepo.findOne({ where: { id: eq(id) }, relations: { customer: true } });
        if (!order) throw new NotFoundException(`Order ${id} not found`);
        return order;
      }

      async updateNotes(id, notes, expectedVersion) {
        const order = await this.findOne(id);
        return this.ordersRepo.save({
          ...order,
          notes,
          version: expectedVersion ?? order.version,
        });
      }

      async softRemove(id) {
        await this.ordersRepo.softDelete({ id: eq(id) });
        return { deleted: true };
      }
    }

    const OrdersController = defineController('/api/orders', {
      tags: ['Orders'],
      guards: [AuthGuard],
      setup() {
        const svc = inject(OrdersService);
        return {
          createCustomer: route.post('/customers', {
            status: 201,
            guards: [RequirePermissions('orders.write')],
            body: s.object({ name: s.string().min(2), email: s.string().email() }),
            handler: ({ body }) => svc.createCustomer(body.name, body.email),
          }),
          list: route.get('/', {
            guards: [RequirePermissions('orders.read')],
            handler: () => svc.list(),
          }),
          getOne: route.get('/:id', {
            params: s.object({ id: s.string().uuid() }),
            guards: [RequirePermissions('orders.read')],
            handler: ({ params }) => svc.findOne(params.id),
          }),
          create: route.post('/', {
            status: 201,
            body: CreateOrderSchema,
            guards: [RequirePermissions('orders.write')],
            handler: ({ body }) => svc.createOrder(body),
          }),
          patchNotes: route.patch('/:id', {
            params: s.object({ id: s.string().uuid() }),
            body: s.object({ notes: s.string(), version: s.number().int().optional() }),
            guards: [RequirePermissions('orders.write')],
            handler: ({ params, body }) => svc.updateNotes(params.id, body.notes, body.version),
          }),
          remove: route.delete('/:id', {
            params: s.object({ id: s.string().uuid() }),
            guards: [RequirePermissions('orders.write')],
            handler: ({ params }) => svc.softRemove(params.id),
          }),
        };
      },
    });

    const OrdersModule = defineModule({
      name: 'OrdersModule',
      imports: [OrmModule.forFeature([OrderEntity, CustomerEntity])],
      controllers: [OrdersController],
      providers: [OrdersService],
      exports: [OrdersService],
    });

    const AppModule = defineModule({
      name: 'FullstackAppModule',
      imports: [
        AuthModule.forRoot({ jwt: { algorithm: 'HS256', secret: 'orm-test-secret' } }),
        OrmModule.forRoot({
          type: 'sqlite',
          database: ':memory:',
          entities: [CustomerEntity, OrderEntity],
          synchronize: true,
        }),
        HealthModule.forRoot(),
        OrdersModule,
      ],
    });

    const app = await createServer(AppModule);
    const ds = app.get(DataSource);
    assert.equal(ds.isInitialized, true);

    const jwt = app.get(JwtService);
    const authHeaders = {
      authorization: `Bearer ${jwt.sign({ sub: 'u1', tenantId: 'tenant-acme', permissions: ['orders.read', 'orders.write'] })}`,
    };

    try {
      // 1. Create customer via validated endpoint
      const custRes = await app.fetch('/api/orders/customers', {
        method: 'POST',
        headers: authHeaders,
        json: { name: 'Acme Corp', email: 'orders@acme.dev' },
      });
      assert.equal(custRes.status, 201);
      const customer = await custRes.json();
      assert.ok(customer.id);

      // 2. Create order (DTO derived via OrderEntity.toSchema().pick().extend())
      const ordRes = await app.fetch('/api/orders', {
        method: 'POST',
        headers: authHeaders,
        json: { orderNumber: 'ORD-2026-01', customerId: customer.id, notes: 'Rush' },
      });
      assert.equal(ordRes.status, 201);
      const created = await ordRes.json();
      assert.equal(created.tenantId, 'tenant-acme');
      assert.equal(created.orderNumber, 'ORD-2026-01');
      assert.equal(created.version, 1);

      // 3. List with eager relation loading
      const listRes = await app.fetch('/api/orders', { headers: authHeaders });
      assert.equal(listRes.status, 200);
      const items = await listRes.json();
      assert.equal(items.length, 1);
      assert.equal(items[0].customer.name, 'Acme Corp');

      // 4. Optimistic locking update (valid version succeeds -> version 2; stale version 1 -> 409 Conflict!)
      const updOk = await app.fetch(`/api/orders/${created.id}`, {
        method: 'PATCH',
        headers: authHeaders,
        json: { notes: 'Updated', version: 1 },
      });
      assert.equal(updOk.status, 200);
      assert.equal((await updOk.json()).version, 2);

      const updStale = await app.fetch(`/api/orders/${created.id}`, {
        method: 'PATCH',
        headers: authHeaders,
        json: { notes: 'Stale write', version: 1 },
      });
      assert.equal(updStale.status, 409);
      const problem = await updStale.json();
      assert.equal(problem.title, 'Optimistic Lock Conflict');

      // 5. Soft delete hides row from subsequent GET -> 404
      const delRes = await app.fetch(`/api/orders/${created.id}`, {
        method: 'DELETE',
        headers: authHeaders,
      });
      assert.equal(delRes.status, 200);
      const afterDel = await app.fetch(`/api/orders/${created.id}`, { headers: authHeaders });
      assert.equal(afterDel.status, 404);
    } finally {
      await app[ASYNC_DISPOSE]();
    }

    // Verify graceful shutdown destroyed DataSource cleanly
    assert.equal(ds.isInitialized, false);
  });

  it('supports OrmModule.forRootAsync reading database settings from ConfigService', async () => {
    const NoteEntity = defineEntity({
      name: 'Note',
      table: 'notes',
      columns: {
        id: col.int().primaryKey().autoIncrement(),
        body: col.text().notNull(),
      },
    });

    const AppModule = defineModule({
      name: 'AsyncOrmApp',
      imports: [
        ConfigModule.forRoot({
          envFilePath: false,
          source: { DB_PATH: ':memory:' },
          schema: s.object({ DB_PATH: s.string().min(1) }),
        }),
        OrmModule.forRootAsync({
          inject: [ConfigService],
          useFactory: (cfg) => ({
            type: 'sqlite',
            database: cfg.get('DB_PATH'),
            entities: [NoteEntity],
            synchronize: true,
          }),
        }),
        OrmModule.forFeature([NoteEntity]),
      ],
    });

    const app = await createServer(AppModule);
    try {
      const repo = app.get(getRepositoryToken(NoteEntity));
      const saved = await repo.save({ body: 'configured-async' });
      assert.equal(saved.body, 'configured-async');
      assert.equal(await repo.count(), 1);
    } finally {
      await app.close();
    }
  });
});
