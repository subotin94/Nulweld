import { DataSource, eq, getRepositoryToken, type Repository } from '../../packages/orm/index.js';
import {
  ArrayMinSize,
  Default,
  IsArray,
  IsBoolean,
  IsEnum,
  IsInt,
  IsNullable,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
  MinLength,
  ToBoolean,
  ToNumber,
  Transform,
  Trim,
  Type,
  ValidateNested,
  classToSchema,
} from '../../packages/schema/index.js';
import {
  AuthGuard,
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Ctx,
  Delete,
  EventBus,
  Get,
  HttpCode,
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
} from '../../packages/server/index.js';
import {
  CustomerEntity,
  ORDER_CURRENCIES,
  ORDER_STATUSES,
  OrderEntity,
  OrderItemEntity,
  type Customer,
  type Order,
  type OrderCurrency,
  type OrderItem,
  type OrderStatus,
} from './entities.ts';
import {
  ORDER_CHANGED_EVENT,
  OrdersGateway,
  OrdersRealtimeHub,
  OrdersStreamController,
  RealtimeAuthGuard,
  type OrderRealtimeEvent,
} from './orders.gateway.ts';

export class OrderItemInputDto {
  @Trim()
  @IsString()
  @MinLength(1)
  @MaxLength(64)
  sku!: string;

  @Trim()
  @IsString()
  @MinLength(1)
  @MaxLength(200)
  description!: string;

  @IsOptional()
  @Default(1)
  @ToNumber()
  @IsInt()
  @Min(1)
  quantity: number = 1;

  @ToNumber()
  @IsNumber()
  @Min(0)
  unitPrice!: number;
}

export class CreateOrderDto {
  @Trim()
  @IsString()
  @MinLength(2)
  @MaxLength(64)
  orderNumber!: string;

  @IsUUID()
  customerId!: string;

  @IsOptional()
  @Default('EUR')
  @IsEnum(ORDER_CURRENCIES)
  currency: OrderCurrency = 'EUR';

  @IsOptional()
  @IsNullable()
  @IsString()
  @MaxLength(1000)
  notes?: string | null;

  @IsOptional()
  @ToNumber()
  @IsNumber()
  @Min(0)
  totalAmount?: number;

  @IsOptional()
  @IsArray()
  @ArrayMinSize(1)
  @ValidateNested({ each: true })
  @Type(() => OrderItemInputDto)
  items?: OrderItemInputDto[];
}

export class UpdateOrderDto {
  @IsOptional()
  @IsEnum(ORDER_CURRENCIES)
  currency?: OrderCurrency;

  @IsOptional()
  @IsNullable()
  @IsString()
  @MaxLength(1000)
  notes?: string | null;
}

export class ConfirmOrderDto {
  @ToNumber()
  @IsInt()
  @Min(1)
  version!: number;
}

export class ListOrdersQueryDto {
  @IsOptional()
  @Default(1)
  @ToNumber()
  @IsInt()
  @Min(1)
  @Max(100000)
  page: number = 1;

  @IsOptional()
  @Default(20)
  @ToNumber()
  @IsInt()
  @Min(1)
  @Max(100)
  pageSize: number = 20;

  @IsOptional()
  @IsEnum(ORDER_STATUSES)
  status?: OrderStatus;

  @IsOptional()
  @Default(false)
  @ToBoolean()
  @IsBoolean()
  withDeleted: boolean = false;
}

export class OrderIdParamDto {
  @IsUUID()
  id!: string;
}

export const OrderItemInputSchema = classToSchema(OrderItemInputDto);
export const CreateOrderSchema = classToSchema(CreateOrderDto);
export const UpdateOrderSchema = classToSchema(UpdateOrderDto);
export const ConfirmOrderSchema = classToSchema(ConfirmOrderDto);
export const ListOrdersQuerySchema = classToSchema(ListOrdersQueryDto);
export const OrderIdParamSchema = classToSchema(OrderIdParamDto);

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

  async list(opts: { page: number; pageSize: number; status?: string; withDeleted?: boolean }) {
    const where = opts.status ? { status: eq(opts.status) } : undefined;
    const [items, total] = await this.ordersRepo.findAndCount({
      where,
      relations: { customer: true, items: true },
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

  async findById(id: string, opts: { withDeleted?: boolean } = {}) {
    const order = await this.ordersRepo.findOne({
      where: { id: eq(id) },
      relations: { customer: true, items: true },
      withDeleted: Boolean(opts.withDeleted),
    });
    if (!order) {
      throw new NotFoundException(`Order ${id} not found`);
    }
    return order;
  }

  async create(dto: CreateOrderDto, actorEmail?: string) {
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

    const hasItems = Array.isArray(dto.items) && dto.items.length > 0;
    if (!hasItems && dto.totalAmount !== undefined) {
      const parsedTotal = Number(dto.totalAmount);
      if (!Number.isFinite(parsedTotal) || parsedTotal < 0) {
        throw new BadRequestException('totalAmount must be a finite non-negative number');
      }
    }

    const normalizedItems = hasItems
      ? dto.items!.map((item) => {
          const price = Number(item.unitPrice);
          const qty = Number(item.quantity);
          if (!Number.isFinite(price) || price < 0 || !Number.isSafeInteger(qty) || qty < 1) {
            throw new BadRequestException('Order line item quantity and unitPrice must be valid finite numbers');
          }
          return {
            sku: item.sku,
            description: item.description,
            quantity: qty,
            unitPrice: price.toFixed(2),
          };
        })
      : [
          {
            sku: 'STD-LINE-01',
            description: 'Standard Fulfillment Line Item',
            quantity: 1,
            unitPrice: Number(dto.totalAmount ?? 0).toFixed(2),
          },
        ];

    const computedTotal = hasItems
      ? normalizedItems
          .reduce((sum, item) => sum + item.quantity * Number(item.unitPrice), 0)
          .toFixed(2)
      : Number(dto.totalAmount ?? 0).toFixed(2);

    let createdId: string;
    try {
      createdId = await this.dataSource.transaction(async () => {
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
      const msg = `${err?.message || ''} ${err?.cause?.message || ''}`;
      if (/\bUNIQUE\s+constraint\s+failed\b|\bduplicate\s+key\b|\bDuplicate\s+entry\b/i.test(msg)) {
        throw new ConflictException(`Order number "${dto.orderNumber}" already exists`);
      }
      throw err;
    }

    const hydrated = await this.findById(createdId);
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

  async update(id: string, dto: UpdateOrderDto, _actorEmail?: string) {
    const existing = await this.ordersRepo.findOne({
      where: { id: eq(id) },
    });
    if (!existing) {
      throw new NotFoundException(`Order ${id} not found`);
    }

    if (dto.currency !== undefined && dto.currency !== existing.currency && existing.status !== 'draft') {
      throw new BadRequestException(
        `Cannot change currency on a "${existing.status}" order; currency may only be updated while in "draft" status.`,
      );
    }

    const patch: Record<string, any> = { id: existing.id, version: existing.version };
    if (dto.currency !== undefined) patch.currency = dto.currency;
    if (dto.notes !== undefined) patch.notes = dto.notes;

    await this.ordersRepo.save(patch);
    const updated = await this.findById(existing.id);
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
  async confirm(id: string, expectedVersion: number, _actorEmail?: string) {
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

    const updated = await this.findById(existing.id);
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

  async softDelete(id: string, _actorEmail?: string) {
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

  async restore(id: string, _actorEmail?: string) {
    const existing = await this.ordersRepo.findOne({
      where: { id: eq(id) },
      withDeleted: true,
    });
    if (!existing) {
      throw new NotFoundException(`Order ${id} not found`);
    }

    await this.ordersRepo.restore(existing.id);
    const restored = await this.findById(existing.id);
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

  @Get('/', { summary: 'List paginated orders with customer and line-item relations' })
  @RequirePermissions('orders.read')
  list(@Query(ListOrdersQueryDto) query: ListOrdersQueryDto) {
    return this.ordersService.list({
      page: query.page,
      pageSize: query.pageSize,
      status: query.status,
      withDeleted: query.withDeleted,
    });
  }

  @Get('/:id', { summary: 'Get a single order by UUID with customer and items' })
  @RequirePermissions('orders.read')
  getOne(@Param(OrderIdParamDto) params: OrderIdParamDto) {
    return this.ordersService.findById(params.id);
  }

  @Post('/', { summary: 'Create a new draft order with line items inside a transaction' })
  @HttpCode(201)
  @RequirePermissions('orders.write')
  create(@Body(CreateOrderDto) body: CreateOrderDto, @Ctx() ctx: ExecutionContext) {
    return this.ordersService.create(body, ctx.user?.email);
  }

  @Patch('/:id', { summary: 'Update an order currency or notes' })
  @RequirePermissions('orders.write')
  update(
    @Param(OrderIdParamDto) params: OrderIdParamDto,
    @Body(UpdateOrderDto) body: UpdateOrderDto,
    @Ctx() ctx: ExecutionContext,
  ) {
    return this.ordersService.update(params.id, body, ctx.user?.email);
  }

  @Post('/:id/confirm', { summary: 'Confirm an order using version-checked optimistic locking' })
  @RequirePermissions('orders.confirm')
  confirm(
    @Param(OrderIdParamDto) params: OrderIdParamDto,
    @Body(ConfirmOrderDto) body: ConfirmOrderDto,
    @Ctx() ctx: ExecutionContext,
  ) {
    return this.ordersService.confirm(params.id, body.version, ctx.user?.email);
  }

  @Delete('/:id', { summary: 'Soft-delete an order (reversible via restore)' })
  @RequirePermissions('orders.delete')
  remove(@Param(OrderIdParamDto) params: OrderIdParamDto, @Ctx() ctx: ExecutionContext) {
    return this.ordersService.softDelete(params.id, ctx.user?.email);
  }

  @Post('/:id/restore', { summary: 'Restore a soft-deleted order' })
  @RequirePermissions('orders.write')
  restore(@Param(OrderIdParamDto) params: OrderIdParamDto, @Ctx() ctx: ExecutionContext) {
    return this.ordersService.restore(params.id, ctx.user?.email);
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
