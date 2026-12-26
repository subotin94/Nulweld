import {
  IsDefined,
  IsOptional,
  IsNullable,
  IsString,
  IsNumber,
  IsInt,
  IsBoolean,
  IsDate,
  IsArray,
  IsObject,
  IsEnum,
  IsNotEmpty,
  MinLength,
  MaxLength,
  Length,
  IsEmail,
  IsUrl,
  IsUUID,
  Matches,
  IsIn,
  Min,
  Max,
  IsPositive,
  IsNegative,
  ArrayMinSize,
  ArrayMaxSize,
  ValidateNested,
  Type,
  Transform,
  Trim,
  ToLowerCase,
  ToNumber,
  ToBoolean,
  ToDate,
  Default,
  Expose,
  Exclude,
} from '../../packages/schema/index.js';

export const OrderStatus = {
  DRAFT: 'draft',
  CONFIRMED: 'confirmed',
  SHIPPED: 'shipped',
} as const;

export type OrderStatusValue = (typeof OrderStatus)[keyof typeof OrderStatus];

export class AddressDto {
  @Trim()
  @IsString()
  @MinLength(2)
  @MaxLength(80)
  street!: string;

  @Trim()
  @IsString()
  @IsNotEmpty()
  city!: string;

  @IsOptional()
  @IsString()
  @Length(2, 10)
  zip?: string;
}

export class OrderLineDto {
  @Trim()
  @IsString()
  @Matches(/^[A-Z]{2,4}-\d{3,6}$/, { message: 'sku must match pattern AA-1234' })
  sku!: string;

  @ToNumber()
  @IsInt()
  @IsPositive()
  @Max(10000)
  quantity!: number;

  @ToNumber()
  @IsNumber()
  @Min(0)
  unitPrice!: number;
}

export class BaseAuditedDto {
  @IsOptional()
  @IsUUID()
  correlationId?: string;

  @Trim()
  @ToLowerCase()
  @IsEmail()
  email!: string;
}

export class CreateOrderDto extends BaseAuditedDto {
  @Trim()
  @IsString()
  @MinLength(3)
  @MaxLength(64)
  customerName!: string;

  @Default(OrderStatus.DRAFT)
  @IsEnum(OrderStatus)
  status!: OrderStatusValue;

  @Default('EUR')
  @IsIn(['EUR', 'USD', 'GBP'])
  currency!: string;

  @IsOptional()
  @IsUrl()
  callbackUrl?: string;

  @ToBoolean()
  @Default(false)
  @IsBoolean()
  expedited!: boolean;

  @IsOptional()
  @ToDate()
  @IsDate()
  requestedDeliveryAt?: Date;

  @IsOptional()
  @IsNullable()
  @IsString()
  notes?: string | null;

  @ValidateNested()
  @Type(() => AddressDto)
  shippingAddress!: AddressDto;

  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(25)
  @ValidateNested({ each: true })
  @Type(() => OrderLineDto)
  items!: OrderLineDto[];

  @Default([])
  @IsArray()
  @IsString({ each: true })
  tags!: string[];

  @IsOptional()
  @IsObject()
  metadata?: Record<string, unknown>;

  internalUntouchedField = 'server-only';
}

export class UpdateOrderDto extends CreateOrderDto {
  @IsDefined()
  @IsUUID()
  id!: string;

  @IsOptional()
  @ToNumber()
  @IsNumber()
  @IsNegative()
  creditAdjustment?: number;
}

@Exclude()
export class PublicUserDto {
  @Expose()
  @IsUUID()
  id!: string;

  @Expose({ name: 'user_email' })
  @Trim()
  @ToLowerCase()
  @IsEmail()
  email!: string;

  @Expose({ groups: ['admin'] })
  @IsString()
  role!: string;

  @IsString()
  passwordHash!: string;
}

export class SecretHolderDto {
  @IsString()
  username!: string;

  @Exclude()
  @IsString()
  password!: string;

  @Exclude({ toPlainOnly: true })
  @IsOptional()
  @IsString()
  apiSecret?: string;

  @Transform(({ value }) => (value instanceof Date ? value.toISOString() : value), {
    toPlainOnly: true,
  })
  @IsOptional()
  @ToDate()
  @IsDate()
  createdAt?: Date;
}

export class GroupedDto {
  @IsString({ groups: ['create', 'update'] })
  @MinLength(2, { groups: ['create'] })
  name!: string;

  @IsString({ groups: ['update'] })
  reason!: string;

  @IsString({ always: true })
  tenantId!: string;
}

export class TransformOrderDto {
  @Trim()
  @ToLowerCase()
  @Transform(({ value }) => (typeof value === 'string' ? `prefix:${value}` : value))
  @IsString()
  code!: string;

  @Default({ flags: ['default'] })
  @IsObject()
  config!: { flags: string[] };
}

export class TreeNodeDto {
  @IsString()
  label!: string;

  @IsOptional()
  @ValidateNested()
  @Type(() => TreeNodeDto)
  parent?: TreeNodeDto;
}

export class BareDecoratorsDto {
  @IsDefined
  @IsString
  @IsNotEmpty
  title!: string;

  @IsOptional
  @IsInt
  count?: number;

  @IsOptional
  @IsBoolean
  active?: boolean;

  @IsOptional
  @IsDate
  scheduledAt?: Date;
}
