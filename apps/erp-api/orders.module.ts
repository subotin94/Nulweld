import { DataSource, eq, getRepositoryToken, type Repository } from '@nulweld/orm';
import {
  AuthGuard,
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Ctx,
  Delete,
  EventBus,
  ForbiddenException,
  Get,
  HttpCode,
  HttpException,
  Inject,
  Injectable,
  Logger,
  Module,
  NotFoundException,
  OrmModule,
  Param,
  Patch,
  Post,
  Query,
  RequirePermissions,
  UseGuards,
  type ExecutionContext,
} from '@nulweld/server';
import {
  ConfirmOrderDto,
  ConfirmOrderSchema,
  CreateOrderDto,
  CreateOrderSchema,
  ListOrdersQueryDto,
  ListOrdersQuerySchema,
  MAX_ORDER_COMPUTED_TOTAL,
  MAX_ORDER_ITEM_QUANTITY,
  MAX_ORDER_ITEM_UNIT_PRICE,
  MAX_ORDER_ITEMS,
  MAX_ORDER_TOTAL_AMOUNT,
  OrderIdParamDto,
  OrderIdParamSchema,
  OrderItemInputDto,
  OrderItemInputSchema,
  UpdateOrderDto,
  UpdateOrderSchema,
} from '@workspace/erp-shared';
import { userHasPermission } from './auth.module.ts';
import {
  CustomerEntity,
  OrderEntity,
  OrderItemEntity,
  type Customer,
  type Order,
  type OrderItem,
} from './entities.ts';
import {
  ORDER_CHANGED_EVENT,
  OrdersGateway,
  OrdersRealtimeHub,
  OrdersStreamController,
  RealtimeAuthGuard,
  type OrderRealtimeEvent,
} from './orders.gateway.ts';

export {
  ConfirmOrderDto,
  ConfirmOrderSchema,
  CreateOrderDto,
  CreateOrderSchema,
  ListOrdersQueryDto,
  ListOrdersQuerySchema,
  OrderIdParamDto,
  OrderIdParamSchema,
  OrderItemInputDto,
  OrderItemInputSchema,
  UpdateOrderDto,
  UpdateOrderSchema,
};

const MAX_COMPUTED_TOTAL_CENTS = Math.round(MAX_ORDER_COMPUTED_TOTAL * 100);

function formatCents(cents: number): string {
  const whole = Math.floor(cents / 100);
  const frac = String(cents % 100).padStart(2, '0');
  return `${whole}.${frac}`;
}

function getDbErrorCodesAndMessage(err: unknown): { codes: string[]; message: string } {
  if (!err || typeof err !== 'object') return { codes: [], message: '' };
  const anyErr = err as Record<string, any>;
  const codes = [
    anyErr.code,
    anyErr.errcode,
    anyErr.errno,
    anyErr.cause?.code,
    anyErr.cause?.errcode,
    anyErr.cause?.errno,
  ]
    .filter((c) => c !== undefined && c !== null)
    .map((c) => String(c).toUpperCase());
  const message = `${anyErr.message || ''} ${anyErr.cause?.message || ''}`;
  return { codes, message };
}

function isUniqueConstraintError(err: unknown): boolean {
  const { codes, message } = getDbErrorCodesAndMessage(err);
  if (codes.some((c) => c === '23505' || c === 'SQLITE_CONSTRAINT_UNIQUE' || c === 'ER_DUP_ENTRY' || c === '1062')) {
    return true;
  }
  return /\bUNIQUE\s+constraint\s+failed\b|\bduplicate\s+key\b|\bDuplicate\s+entry\b/i.test(message);
}

function isForeignKeyConstraintError(err: unknown): boolean {
  const { codes, message } = getDbErrorCodesAndMessage(err);
  if (
    codes.some(
      (c) =>
        c === '23503' ||
        c === 'SQLITE_CONSTRAINT_FOREIGNKEY' ||
        c === 'ER_NO_REFERENCED_ROW' ||
        c === 'ER_NO_REFERENCED_ROW_2' ||
        c === '1452',
    )
  ) {
    return true;
  }
  return /\bFOREIGN\s+KEY\s+constraint\s+failed\b|\bviolates\s+foreign\s+key\s+constraint\b|\bforeign\s+key\s+constraint\s+fails\b/i.test(
    message,
  );
}

@Injectable()
export class OrdersService {
  private readonly logger: Logger;

  constructor(
    @Inject(getRepositoryToken(OrderEntity)) private readonly ordersRepo: Repository<Order>,
    @Inject(getRepositoryToken(OrderItemEntity)) private readonly itemsRepo: Repository<OrderItem>,
    @Inject(getRepositoryToken(CustomerEntity)) private readonly customersRepo: Repository<Customer>,
    private readonly dataSource: DataSource,
    private readonly eventBus: EventBus,
    logger: Logger,
  ) {
    this.logger = logger.child('OrdersService');
  }

  async list(opts: { page: number; pageSize: number; status?: string; withDeleted?: boolean }, user?: any) {
    const where = opts.status ? { status: eq(opts.status) } : undefined;
    const includeCustomer = userHasPermission(user, 'customers.read');
    const [items, total] = await this.ordersRepo.findAndCount({
      where,
      relations: includeCustomer ? { customer: true, items: true } : { items: true },
      order: { createdAt: 'DESC' },
      take: opts.pageSize,
      skip: (opts.page - 1) * opts.pageSize,
      withDeleted: Boolean(opts.withDeleted),
    });

    return {
      items,
      total,
      page: opts.page,
      pageSize: opts.pageSize,
    };
  }

  async findById(id: string, opts: { withDeleted?: boolean; user?: any } = {}) {
    const includeCustomer = userHasPermission(opts.user, 'customers.read');
    const order = await this.ordersRepo.findOne({
      where: { id: eq(id) },
      relations: includeCustomer ? { customer: true, items: true } : { items: true },
      withDeleted: Boolean(opts.withDeleted),
    });
    if (!order) {
      throw new NotFoundException(`Order ${id} not found`);
    }
    return order;
  }

  async create(dto: CreateOrderDto, user?: any) {
    const hasItems = Array.isArray(dto.items) && dto.items.length > 0;
    const hasTotalAmount = dto.totalAmount !== undefined && dto.totalAmount !== null;

    if (!hasItems && !hasTotalAmount) {
      throw new BadRequestException('Order must provide either non-empty items or an explicit totalAmount');
    }

    if (hasItems && dto.items!.length > MAX_ORDER_ITEMS) {
      throw new BadRequestException(`Order cannot contain more than ${MAX_ORDER_ITEMS} line items`);
    }

    let totalCents = 0;
    let normalizedItems: Array<{ sku: string; description: string; quantity: number; unitPrice: string }>;

    if (hasItems) {
      normalizedItems = dto.items!.map((item) => {
        const price = Number(item.unitPrice);
        const qty = Number(item.quantity);
        if (
          !Number.isFinite(price) ||
          price < 0 ||
          price > MAX_ORDER_ITEM_UNIT_PRICE ||
          !Number.isSafeInteger(qty) ||
          qty < 1 ||
          qty > MAX_ORDER_ITEM_QUANTITY
        ) {
          throw new BadRequestException(
            'Order line item quantity and unitPrice must be valid finite numbers within allowed bounds',
          );
        }
        const unitPriceCents = Math.round(price * 100);
        const lineCents = unitPriceCents * qty;
        if (!Number.isSafeInteger(unitPriceCents) || !Number.isSafeInteger(lineCents) || lineCents < 0) {
          throw new BadRequestException('Order line item total is out of range');
        }
        totalCents += lineCents;
        if (!Number.isSafeInteger(totalCents) || totalCents < 0 || totalCents > MAX_COMPUTED_TOTAL_CENTS) {
          throw new BadRequestException(
            `Computed order total exceeds maximum allowed amount (${MAX_ORDER_COMPUTED_TOTAL.toFixed(2)})`,
          );
        }
        return {
          sku: item.sku,
          description: item.description,
          quantity: qty,
          unitPrice: formatCents(unitPriceCents),
        };
      });
    } else {
      const parsedTotal = Number(dto.totalAmount);
      if (!Number.isFinite(parsedTotal) || parsedTotal < 0 || parsedTotal > MAX_ORDER_TOTAL_AMOUNT) {
        throw new BadRequestException(
          `totalAmount must be a finite number between 0 and ${MAX_ORDER_TOTAL_AMOUNT.toFixed(2)}`,
        );
      }
      totalCents = Math.round(parsedTotal * 100);
      if (!Number.isSafeInteger(totalCents) || totalCents < 0 || totalCents > MAX_COMPUTED_TOTAL_CENTS) {
        throw new BadRequestException('totalAmount is out of range');
      }
      normalizedItems = [
        {
          sku: 'STD-LINE-01',
          description: 'Standard Fulfillment Line Item',
          quantity: 1,
          unitPrice: formatCents(totalCents),
        },
      ];
    }

    const computedTotal = formatCents(totalCents);

    let createdId: string;
    try {
      createdId = await this.dataSource.transaction(async () => {
        const customer = await this.customersRepo.findOneBy({ id: eq(dto.customerId) });
        if (!customer) {
          throw new NotFoundException(`Customer ${dto.customerId} not found`);
        }

        const duplicate = await this.ordersRepo.findOne({
          where: { orderNumber: eq(dto.orderNumber) },
          withDeleted: true,
        });
        if (duplicate) {
          throw new ConflictException(`Order number "${dto.orderNumber}" already exists`);
        }

        const order = await this.ordersRepo.insert({
          orderNumber: dto.orderNumber,
          customerId: dto.customerId,
          status: 'draft',
          totalAmount: computedTotal,
          currency: dto.currency ?? 'EUR',
          notes: dto.notes ?? null,
        });

        for (const item of normalizedItems) {
          await this.itemsRepo.insert({
            orderId: order.id,
            sku: item.sku,
            description: item.description,
            quantity: item.quantity,
            unitPrice: item.unitPrice,
          });
        }

        return order.id;
      });
    } catch (err: any) {
      if (err instanceof HttpException) {
        throw err;
      }
      if (isUniqueConstraintError(err)) {
        throw new ConflictException(`Order number "${dto.orderNumber}" already exists`);
      }
      if (isForeignKeyConstraintError(err)) {
        throw new NotFoundException(`Customer ${dto.customerId} not found`);
      }
      throw err;
    }

    const hydrated = await this.findById(createdId, { user });
    this.emitChange({
      type: 'order.created',
      orderId: hydrated.id,
      orderNumber: hydrated.orderNumber,
      status: hydrated.status,
      version: hydrated.version,
      timestamp: new Date().toISOString(),
    });
    this.logger.info('Order created', { orderId: hydrated.id, orderNumber: hydrated.orderNumber });
    return hydrated;
  }

  async update(id: string, dto: UpdateOrderDto, user?: any) {
    if (dto.currency === undefined && dto.notes === undefined) {
      throw new BadRequestException('Update payload must specify at least one mutable field (currency or notes).');
    }

    const existing = await this.ordersRepo.findOne({
      where: { id: eq(id) },
    });
    if (!existing) {
      throw new NotFoundException(`Order ${id} not found`);
    }

    if (dto.version !== undefined && Number(existing.version) !== dto.version) {
      throw new ConflictException(
        `Order "${existing.orderNumber}" was modified concurrently (expected version ${dto.version}, current version ${existing.version}).`,
      );
    }

    if (dto.currency !== undefined && dto.currency !== existing.currency && existing.status !== 'draft') {
      throw new BadRequestException(
        `Cannot change currency on a "${existing.status}" order; currency may only be updated while in "draft" status.`,
      );
    }

    const expectedVersion = dto.version !== undefined ? dto.version : existing.version;
    const patch: Record<string, any> = { id: existing.id, version: expectedVersion };
    if (dto.currency !== undefined) patch.currency = dto.currency;
    if (dto.notes !== undefined) patch.notes = dto.notes;

    await this.ordersRepo.save(patch);
    const updated = await this.findById(existing.id, { user });
    this.emitChange({
      type: 'order.updated',
      orderId: updated.id,
      orderNumber: updated.orderNumber,
      status: updated.status,
      version: updated.version,
      timestamp: new Date().toISOString(),
    });
    return updated;
  }

  /**
   * Confirm a draft order with strict `draft -> confirmed` state machine enforcement
   * and version-checked optimistic locking (`OptimisticLockError` / `ConflictException` -> HTTP 409).
   */
  async confirm(id: string, expectedVersion: number, user?: any) {
    const existing = await this.ordersRepo.findOne({
      where: { id: eq(id) },
    });
    if (!existing) {
      throw new NotFoundException(`Order ${id} not found`);
    }
    if (Number(existing.version) !== expectedVersion) {
      throw new ConflictException(
        `Order "${existing.orderNumber}" was modified concurrently (expected version ${expectedVersion}, current version ${existing.version}).`,
      );
    }
    if (existing.status !== 'draft') {
      throw new BadRequestException(
        `Only draft orders can be confirmed (current status: "${existing.status}").`,
      );
    }

    await this.ordersRepo.save({
      id: existing.id,
      status: 'confirmed',
      version: expectedVersion,
    });

    const updated = await this.findById(existing.id, { user });
    this.emitChange({
      type: 'order.confirmed',
      orderId: updated.id,
      orderNumber: updated.orderNumber,
      status: updated.status,
      version: updated.version,
      timestamp: new Date().toISOString(),
    });
    this.logger.info('Order confirmed', {
      orderId: updated.id,
      orderNumber: updated.orderNumber,
      version: updated.version,
    });
    return updated;
  }

  async softDelete(id: string, _user?: any) {
    const existing = await this.ordersRepo.findOne({
      where: { id: eq(id) },
    });
    if (!existing) {
      throw new NotFoundException(`Order ${id} not found`);
    }

    await this.ordersRepo.softDelete(existing.id);
    this.emitChange({
      type: 'order.deleted',
      orderId: existing.id,
      orderNumber: existing.orderNumber,
      status: existing.status,
      version: existing.version,
      timestamp: new Date().toISOString(),
    });
    this.logger.info('Order soft-deleted', { orderId: existing.id, orderNumber: existing.orderNumber });
    return { deleted: true as const, soft: true as const, id: existing.id };
  }

  async restore(id: string, user?: any) {
    const existing = await this.ordersRepo.findOne({
      where: { id: eq(id) },
      withDeleted: true,
    });
    if (!existing) {
      throw new NotFoundException(`Order ${id} not found`);
    }
    if (existing.deletedAt === null || existing.deletedAt === undefined) {
      return this.findById(existing.id, { user });
    }

    await this.ordersRepo.restore(existing.id);
    const restored = await this.findById(existing.id, { user });
    this.emitChange({
      type: 'order.restored',
      orderId: restored.id,
      orderNumber: restored.orderNumber,
      status: restored.status,
      version: restored.version,
      timestamp: new Date().toISOString(),
    });
    this.logger.info('Order restored', { orderId: restored.id, orderNumber: restored.orderNumber });
    return restored;
  }

  private emitChange(payload: OrderRealtimeEvent): void {
    this.eventBus.emit(ORDER_CHANGED_EVENT, payload);
  }
}

@Controller({ prefix: '/api/orders', name: 'OrdersController', tags: ['Orders'] })
@UseGuards(AuthGuard)
export class OrdersController {
  constructor(private readonly ordersService: OrdersService) {}

  @Get('/', { summary: 'List paginated orders with line-item relations (and customer when customers.read is granted)' })
  @RequirePermissions('orders.read')
  list(@Query(ListOrdersQueryDto) query: ListOrdersQueryDto, @Ctx() ctx: ExecutionContext) {
    if (
      query.withDeleted &&
      !userHasPermission(ctx.user, 'orders.delete') &&
      !userHasPermission(ctx.user, 'orders.write')
    ) {
      throw new ForbiddenException('Viewing soft-deleted orders requires orders.write or orders.delete permission');
    }
    return this.ordersService.list(
      {
        page: query.page,
        pageSize: query.pageSize,
        status: query.status,
        withDeleted: query.withDeleted,
      },
      ctx.user,
    );
  }

  @Get('/:id', { summary: 'Get a single order by UUID with items (and customer when customers.read is granted)' })
  @RequirePermissions('orders.read')
  getOne(@Param(OrderIdParamDto) params: OrderIdParamDto, @Ctx() ctx: ExecutionContext) {
    return this.ordersService.findById(params.id, { user: ctx.user });
  }

  @Post('/', { summary: 'Create a new draft order with line items inside a transaction' })
  @HttpCode(201)
  @RequirePermissions('orders.write')
  create(@Body(CreateOrderDto) body: CreateOrderDto, @Ctx() ctx: ExecutionContext) {
    return this.ordersService.create(body, ctx.user);
  }

  @Patch('/:id', { summary: 'Update an order currency or notes (with optional version concurrency check)' })
  @RequirePermissions('orders.write')
  update(
    @Param(OrderIdParamDto) params: OrderIdParamDto,
    @Body(UpdateOrderDto) body: UpdateOrderDto,
    @Ctx() ctx: ExecutionContext,
  ) {
    return this.ordersService.update(params.id, body, ctx.user);
  }

  @Post('/:id/confirm', { summary: 'Confirm an order using version-checked optimistic locking' })
  @RequirePermissions('orders.confirm')
  confirm(
    @Param(OrderIdParamDto) params: OrderIdParamDto,
    @Body(ConfirmOrderDto) body: ConfirmOrderDto,
    @Ctx() ctx: ExecutionContext,
  ) {
    return this.ordersService.confirm(params.id, body.version, ctx.user);
  }

  @Delete('/:id', { summary: 'Soft-delete an order (reversible via restore)' })
  @RequirePermissions('orders.delete')
  remove(@Param(OrderIdParamDto) params: OrderIdParamDto, @Ctx() ctx: ExecutionContext) {
    return this.ordersService.softDelete(params.id, ctx.user);
  }

  @Post('/:id/restore', { summary: 'Restore a soft-deleted order' })
  @RequirePermissions('orders.write')
  restore(@Param(OrderIdParamDto) params: OrderIdParamDto, @Ctx() ctx: ExecutionContext) {
    return this.ordersService.restore(params.id, ctx.user);
  }
}

@Module({
  name: 'OrdersModule',
  imports: [OrmModule.forFeature([OrderEntity, OrderItemEntity, CustomerEntity])],
  controllers: [OrdersStreamController, OrdersController],
  providers: [OrdersRealtimeHub, RealtimeAuthGuard, OrdersService],
  gateways: [OrdersGateway],
  exports: [OrdersService, OrdersRealtimeHub],
})
export class OrdersModule {}
