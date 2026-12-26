import {
  Column,
  CreateDateColumn,
  DeleteDateColumn,
  Entity,
  PrimaryGeneratedColumn,
  eq,
  getRepositoryToken,
  type Repository,
} from '../../packages/orm/index.js';
import {
  ArrayMinSize,
  Default,
  IsArray,
  IsEnum,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
  Min,
  MinLength,
  ToNumber,
  Trim,
  Type,
  ValidateNested,
} from '../../packages/schema/index.js';
import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Inject,
  Injectable,
  Module,
  OrmModule,
  Param,
  Post,
  Public,
  Query,
  RequireAnyPermission,
  RequirePermissions,
  RequireRoles,
  UseGuards,
  ValidationPipe,
  type CanActivate,
  type ExecutionContext,
} from '../../packages/server/index.js';

export const WIDGET_TIERS = ['standard', 'pro'] as const;
export type WidgetTier = (typeof WIDGET_TIERS)[number];

@Entity({ name: 'Widget', table: 'widgets' })
export class WidgetEntity {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column('varchar', { length: 64, nullable: false })
  name!: string;

  @Column({ type: 'decimal', precision: 10, scale: 2, default: '0.00' })
  price!: string;

  @Column({ type: 'enum', enum: WIDGET_TIERS, default: 'standard' })
  tier!: WidgetTier;

  @CreateDateColumn()
  createdAt!: Date;

  @DeleteDateColumn()
  deletedAt!: Date | null;
}

export class WidgetTagDto {
  @Trim()
  @IsString()
  @MinLength(2)
  label!: string;
}

export class CreateWidgetDto {
  @Trim()
  @IsString()
  @MinLength(2)
  @MaxLength(64)
  name!: string;

  @ToNumber()
  @IsNumber()
  @Min(0)
  price!: number;

  @IsOptional()
  @Default('standard')
  @IsEnum(WIDGET_TIERS)
  tier: WidgetTier = 'standard';

  @IsOptional()
  @IsArray()
  @ArrayMinSize(1)
  @ValidateNested({ each: true })
  @Type(() => WidgetTagDto)
  tags?: WidgetTagDto[];
}

export class ListWidgetsQueryDto {
  @IsOptional()
  @Default(1)
  @ToNumber()
  @IsInt()
  @Min(1)
  page: number = 1;

  @IsOptional()
  @Default(10)
  @ToNumber()
  @IsInt()
  @Min(1)
  pageSize: number = 10;
}

export class WidgetIdParamDto {
  @IsUUID()
  id!: string;
}

/**
 * Custom auth guard (NOT built-in AuthGuard) that populates `ctx.user` from `x-test-user`.
 * Verifies `@RequireRoles` / `@RequirePermissions` / `@RequireAnyPermission` are enforced
 * automatically by `RequestPipeline` even without built-in `AuthGuard`.
 */
@Injectable()
export class CustomHeaderAuthGuard implements CanActivate {
  canActivate(ctx: ExecutionContext): boolean {
    const raw = ctx.getHeader('x-test-user');
    if (raw) {
      ctx.user = JSON.parse(raw);
    }
    return true;
  }
}

@Injectable()
export class WidgetsService {
  constructor(
    @Inject(getRepositoryToken(WidgetEntity))
    private readonly repo: Repository<WidgetEntity>,
  ) {}

  async list(page: number, pageSize: number) {
    const [items, total] = await this.repo.findAndCount({
      take: pageSize,
      skip: (page - 1) * pageSize,
    });
    return { items, total, page, pageSize };
  }

  async getById(id: string) {
    return this.repo.findOne({ where: { id: eq(id) } });
  }

  async create(dto: CreateWidgetDto) {
    return this.repo.insert({
      name: dto.name,
      price: Number(dto.price).toFixed(2),
      tier: dto.tier,
    });
  }

  async remove(id: string) {
    await this.repo.softDelete(id);
    return { deleted: true, id };
  }
}

@Controller({ prefix: '/api/widgets', name: 'WidgetsController', tags: ['Widgets'] })
@UseGuards(CustomHeaderAuthGuard)
export class WidgetsController {
  constructor(private readonly widgetsService: WidgetsService) {}

  @Get('/public-ping', { summary: 'Public health check' })
  @Public()
  ping() {
    return { ok: true };
  }

  @Get('/', { summary: 'List widgets' })
  @RequirePermissions('widgets.read')
  async list(@Query(ListWidgetsQueryDto) query: ListWidgetsQueryDto) {
    const res = await this.widgetsService.list(query.page, query.pageSize);
    return {
      ...res,
      isDtoInstance: query instanceof ListWidgetsQueryDto,
    };
  }

  @Get('/:id', { summary: 'Get widget by UUID' })
  @RequireAnyPermission('widgets.read', 'widgets.admin')
  async getOne(@Param(WidgetIdParamDto) params: WidgetIdParamDto) {
    const item = await this.widgetsService.getById(params.id);
    return {
      item,
      isParamDto: params instanceof WidgetIdParamDto,
    };
  }

  @Post('/', { summary: 'Create widget' })
  @HttpCode(201)
  @RequirePermissions('widgets.write')
  async create(@Body(CreateWidgetDto) dto: CreateWidgetDto) {
    const saved = await this.widgetsService.create(dto);
    return {
      widget: saved,
      isDtoInstance: dto instanceof CreateWidgetDto,
      firstTagIsInstance: Array.isArray(dto.tags) && dto.tags.length > 0 ? dto.tags[0] instanceof WidgetTagDto : null,
      dtoKeys: Object.keys(dto),
    };
  }

  @Post('/strict', { summary: 'Create widget rejecting unknown properties' })
  @HttpCode(201)
  @RequirePermissions('widgets.write')
  createStrict(
    @Body(new ValidationPipe(CreateWidgetDto, { forbidNonWhitelisted: true }))
    dto: CreateWidgetDto,
  ) {
    return {
      isDtoInstance: dto instanceof CreateWidgetDto,
      name: dto.name,
      price: dto.price,
      tier: dto.tier,
    };
  }

  @Delete('/:id', { summary: 'Delete widget (ADMIN only)' })
  @RequireRoles('ADMIN')
  remove(@Param(WidgetIdParamDto) params: WidgetIdParamDto) {
    return this.widgetsService.remove(params.id);
  }
}

@Controller({ prefix: '/api/mixed', name: 'MixedPublicController' })
@Public()
export class MixedPublicController {
  @Get('/open')
  open() {
    return { open: true };
  }

  @Get('/locked')
  @UseGuards(CustomHeaderAuthGuard)
  @RequireRoles('ADMIN')
  locked() {
    return { secret: 'admin-only' };
  }
}

@Module({
  name: 'WidgetsModule',
  imports: [
    OrmModule.forRoot({
      type: 'sqlite',
      database: ':memory:',
      synchronize: true,
      entities: [WidgetEntity],
    }),
    OrmModule.forFeature([WidgetEntity]),
  ],
  controllers: [WidgetsController, MixedPublicController],
  providers: [CustomHeaderAuthGuard, WidgetsService],
})
export class WidgetsAppModule {}
