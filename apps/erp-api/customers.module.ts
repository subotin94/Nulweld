import { DataSource, eq, getRepositoryToken, type Repository } from '@nulweld/orm';
import {
  AuthGuard,
  Body,
  ConflictException,
  Controller,
  Ctx,
  Get,
  HttpCode,
  Inject,
  Injectable,
  Logger,
  Module,
  NotFoundException,
  OrmModule,
  Param,
  Post,
  RequirePermissions,
  UseGuards,
  type ExecutionContext,
} from '@nulweld/server';
import {
  CreateCustomerDto,
  CreateCustomerSchema,
  CustomerIdParamDto,
  CustomerIdParamSchema,
} from '@workspace/erp-shared';
import { userHasPermission } from './auth.module.ts';
import {
  CustomerEntity,
  OrderEntity,
  type Customer,
  type Order,
} from './entities.ts';

export {
  CreateCustomerDto,
  CreateCustomerSchema,
  CustomerIdParamDto,
  CustomerIdParamSchema,
};

function isUniqueConstraintError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const anyErr = err as Record<string, any>;
  const codes = [anyErr.code, anyErr.errcode, anyErr.errno, anyErr.cause?.code, anyErr.cause?.errcode]
    .filter((c) => c !== undefined && c !== null)
    .map((c) => String(c).toUpperCase());
  if (codes.some((c) => c === '23505' || c === 'SQLITE_CONSTRAINT_UNIQUE' || c === 'ER_DUP_ENTRY' || c === '1062')) {
    return true;
  }
  const msg = `${anyErr.message || ''} ${anyErr.cause?.message || ''}`;
  return /\bUNIQUE\s+constraint\s+failed\b|\bduplicate\s+key\b|\bDuplicate\s+entry\b/i.test(msg);
}

@Injectable()
export class CustomersService {
  private readonly logger: Logger;

  constructor(
    @Inject(getRepositoryToken(CustomerEntity)) private readonly customersRepo: Repository<Customer>,
    @Inject(getRepositoryToken(OrderEntity)) private readonly ordersRepo: Repository<Order>,
    private readonly dataSource: DataSource,
    logger: Logger,
  ) {
    this.logger = logger.child('CustomersService');
  }

  async list(user?: any) {
    const [customers, total] = await this.customersRepo.findAndCount({
      order: { name: 'ASC' },
    });

    if (!userHasPermission(user, 'orders.read')) {
      return { items: customers, total };
    }

    // Aggregate active order counts & per-currency totals in SQL (avoids loading all orders into RAM
    // and never sums mixed EUR + USD amounts together).
    const aggResult = await this.dataSource.query(
      'SELECT customer_id, currency, COUNT(*) AS order_count, COALESCE(SUM(CAST(total_amount AS REAL)), 0) AS total_amount FROM orders WHERE deleted_at IS NULL GROUP BY customer_id, currency',
    );
    const orderStats = new Map<string, { count: number; totalsByCurrency: Record<string, number> }>();
    for (const row of aggResult.rows || []) {
      const cid = String(row.customer_id ?? row.customerId ?? '');
      const currency = String(row.currency || 'EUR');
      if (!cid) continue;
      const prev = orderStats.get(cid) || { count: 0, totalsByCurrency: {} };
      prev.count += Number(row.order_count || 0);
      prev.totalsByCurrency[currency] = (prev.totalsByCurrency[currency] || 0) + Number(row.total_amount || 0);
      orderStats.set(cid, prev);
    }

    const items = customers.map((c) => {
      const stats = orderStats.get(c.id) || { count: 0, totalsByCurrency: {} };
      const orderTotalsByCurrency: Record<string, string> = {};
      const currencies = Object.keys(stats.totalsByCurrency).sort();
      for (const cur of currencies) {
        orderTotalsByCurrency[cur] = stats.totalsByCurrency[cur].toFixed(2);
      }
      const primaryCurrency = currencies.length === 1 ? currencies[0] : null;
      const orderVolume =
        currencies.length === 0
          ? '0.00'
          : currencies.length === 1
            ? orderTotalsByCurrency[currencies[0]]
            : null;
      return {
        ...c,
        orderCount: stats.count,
        orderVolume,
        primaryCurrency,
        orderTotalsByCurrency,
      };
    });

    return { items, total };
  }

  async findById(id: string, user?: any) {
    const includeOrders = userHasPermission(user, 'orders.read');
    const customer = await this.customersRepo.findOne({
      where: { id: eq(id) },
      ...(includeOrders ? { relations: { orders: true } } : {}),
    });
    if (!customer) {
      throw new NotFoundException(`Customer ${id} not found`);
    }
    return customer;
  }

  async create(dto: CreateCustomerDto) {
    const existing = await this.customersRepo.findOne({
      where: { email: eq(dto.email) },
      withDeleted: true,
    });
    if (existing) {
      throw new ConflictException(`Customer with email "${dto.email}" already exists`);
    }

    try {
      const created = await this.customersRepo.insert({
        name: dto.name,
        email: dto.email,
        company: dto.company,
        tier: dto.tier,
      });
      this.logger.info('Customer created', { customerId: created.id, company: created.company });
      return created;
    } catch (err) {
      if (isUniqueConstraintError(err)) {
        throw new ConflictException(`Customer with email "${dto.email}" already exists`);
      }
      throw err;
    }
  }
}

@Controller({ prefix: '/api/customers', name: 'CustomersController', tags: ['Customers'] })
@UseGuards(AuthGuard)
export class CustomersController {
  constructor(private readonly customersService: CustomersService) {}

  @Get('/', { summary: 'List all active customers (with order summary metrics when orders.read is granted)' })
  @RequirePermissions('customers.read')
  list(@Ctx() ctx: ExecutionContext) {
    return this.customersService.list(ctx.user);
  }

  @Get('/:id', { summary: 'Get a single customer and its active orders (when orders.read is granted)' })
  @RequirePermissions('customers.read')
  getOne(@Param(CustomerIdParamDto) params: CustomerIdParamDto, @Ctx() ctx: ExecutionContext) {
    return this.customersService.findById(params.id, ctx.user);
  }

  @Post('/', { summary: 'Create a new customer record' })
  @HttpCode(201)
  @RequirePermissions('customers.write')
  create(@Body(CreateCustomerDto) body: CreateCustomerDto) {
    return this.customersService.create(body);
  }
}

@Module({
  name: 'CustomersModule',
  imports: [OrmModule.forFeature([CustomerEntity, OrderEntity])],
  controllers: [CustomersController],
  providers: [CustomersService],
  exports: [CustomersService],
})
export class CustomersModule {}
