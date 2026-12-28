import {
  ArrayMaxSize,
  ArrayMinSize,
  Default,
  IsArray,
  IsBoolean,
  IsEmail,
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
  ToLowerCase,
  ToNumber,
  Trim,
  Type,
  ValidateNested,
  classToSchema,
  s,
  type Infer,
} from '@nulweld/schema';

// ============================================================================
// Shared Domain Constants & Union Types
// ============================================================================

export const USER_ROLES = ['ADMIN', 'VIEWER'] as const;
export type UserRole = (typeof USER_ROLES)[number];

export const CUSTOMER_TIERS = ['standard', 'priority', 'enterprise'] as const;
export type CustomerTier = (typeof CUSTOMER_TIERS)[number];

export const ORDER_STATUSES = ['draft', 'confirmed', 'shipped', 'cancelled'] as const;
export type OrderStatus = (typeof ORDER_STATUSES)[number];

export const ORDER_CURRENCIES = ['EUR', 'USD'] as const;
export type OrderCurrency = (typeof ORDER_CURRENCIES)[number];

export const ADMIN_PERMISSIONS: readonly string[] = Object.freeze([
  'orders.read',
  'orders.write',
  'orders.delete',
  'orders.confirm',
  'customers.read',
  'customers.write',
  'admin.access',
  'admin.orders.read',
  'admin.orders.write',
  'admin.orders.delete',
  'admin.customers.read',
  'admin.customers.write',
  'admin.customers.delete',
  'admin.users.read',
  'admin.users.write',
  'admin.users.delete',
]);

export const VIEWER_PERMISSIONS: readonly string[] = Object.freeze([
  'orders.read',
  'customers.read',
  'admin.access',
  'admin.orders.read',
  'admin.customers.read',
  'admin.users.read',
]);

export const ALL_PERMISSIONS: readonly string[] = Object.freeze([
  ...new Set([...ADMIN_PERMISSIONS, ...VIEWER_PERMISSIONS]),
]);

// ============================================================================
// Shared API & Realtime Contracts
// ============================================================================

export interface AuthUser {
  id: string;
  email: string;
  fullName: string;
  role: 'ADMIN' | 'VIEWER' | string;
  permissions: string[];
  active: boolean;
  createdAt?: string;
}

export interface LoginResponse {
  accessToken: string;
  tokenType: 'Bearer';
  user: AuthUser;
}

export interface CustomerDto {
  id: string;
  name: string;
  email: string;
  company: string;
  tier: CustomerTier;
  createdAt?: string;
  updatedAt?: string;
  deletedAt?: string | null;
}

export interface CustomerSummary extends CustomerDto {
  orderCount?: number;
  orderVolume?: string | null;
  primaryCurrency?: string | null;
  orderTotalsByCurrency?: Record<string, string>;
}

export interface PersonaInfo {
  key: 'admin' | 'viewer';
  label: string;
  fullName: string;
  email: string;
  role: string;
  description: string;
}

export interface PersonasResponse {
  demoMode: boolean;
  personas: PersonaInfo[];
}

export interface RealtimeTicketResponse {
  ticket: string;
  expiresIn: number;
}

export interface OrderItemDto {
  id: string;
  orderId?: string;
  sku: string;
  description: string;
  quantity: number;
  unitPrice: string;
}

export interface OrderDto {
  id: string;
  orderNumber: string;
  customerId: string;
  status: OrderStatus;
  totalAmount: string;
  currency: OrderCurrency;
  notes: string | null;
  version: number;
  createdAt: string;
  updatedAt: string;
  deletedAt: string | null;
  customer?: {
    id: string;
    name: string;
    email: string;
    company: string;
    tier: string;
  } | null;
  items?: OrderItemDto[];
}

export interface OrdersListResponse {
  items: OrderDto[];
  total: number;
  page: number;
  pageSize: number;
}

export interface CustomersListResponse {
  items: CustomerSummary[];
  total: number;
}

export interface OrderRealtimeEvent {
  type: 'order.created' | 'order.confirmed' | 'order.deleted' | 'order.restored' | 'order.updated';
  orderId: string;
  orderNumber?: string;
  status?: string;
  version?: number;
  timestamp: string;
}

export interface OrderRealtimeMessage {
  type: 'connected' | 'order.created' | 'order.confirmed' | 'order.deleted' | 'order.restored' | 'order.updated' | 'pong';
  orderId?: string;
  orderNumber?: string;
  status?: string;
  version?: number;
  actor?: string;
  room?: string;
  timestamp: string;
}

// ============================================================================
// Shared Isomorphic Validation DTOs & Schemas
// ============================================================================

export const MAX_ORDER_ITEM_QUANTITY = 1_000_000;
export const MAX_ORDER_ITEM_UNIT_PRICE = 10_000_000;
export const MAX_ORDER_TOTAL_AMOUNT = 999_999_999.99;
export const MAX_ORDER_COMPUTED_TOTAL = 9_999_999_999.99;
export const MAX_ORDER_ITEMS = 100;
export const MAX_PASSWORD_LENGTH = 128;

export class LoginDto {
  @Trim()
  @ToLowerCase()
  @IsEmail({ message: 'Please provide a valid email address' })
  @MaxLength(160)
  email!: string;

  @IsString()
  @MinLength(1, { message: 'Password is required' })
  @MaxLength(MAX_PASSWORD_LENGTH, { message: `Password must not exceed ${MAX_PASSWORD_LENGTH} characters` })
  password!: string;
}

export const CreateOrderFormSchema = s.object({
  orderNumber: s.string().trim().min(3, 'Order number must be at least 3 characters').max(64),
  customerId: s.string().uuid('Please choose a valid customer'),
  currency: s.enum(ORDER_CURRENCIES).default('EUR'),
  sku: s.string().trim().min(2, 'SKU must be at least 2 characters').max(64),
  description: s.string().trim().min(3, 'Item description must be at least 3 characters').max(200),
  quantity: s.coerce
    .number()
    .int()
    .min(1, 'Quantity must be at least 1')
    .max(MAX_ORDER_ITEM_QUANTITY, `Quantity cannot exceed ${MAX_ORDER_ITEM_QUANTITY}`),
  unitPrice: s.coerce
    .number()
    .positive('Unit price must be greater than 0')
    .max(MAX_ORDER_ITEM_UNIT_PRICE, `Unit price cannot exceed ${MAX_ORDER_ITEM_UNIT_PRICE}`),
  notes: s.string().max(1000).optional(),
});

export type CreateOrderFormValues = Infer<typeof CreateOrderFormSchema>;

export class OrderItemInputDto {
  @Trim()
  @IsString()
  @MinLength(2)
  @MaxLength(64)
  sku!: string;

  @Trim()
  @IsString()
  @MinLength(3)
  @MaxLength(200)
  description!: string;

  @IsOptional()
  @Default(1)
  @ToNumber()
  @IsInt()
  @Min(1)
  @Max(MAX_ORDER_ITEM_QUANTITY)
  quantity: number = 1;

  @ToNumber()
  @IsNumber()
  @Min(0)
  @Max(MAX_ORDER_ITEM_UNIT_PRICE)
  unitPrice!: number;
}

export class CreateOrderDto {
  @Trim()
  @IsString()
  @MinLength(3)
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
  @Max(MAX_ORDER_TOTAL_AMOUNT)
  totalAmount?: number;

  @IsOptional()
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(MAX_ORDER_ITEMS)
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

  @IsOptional()
  @ToNumber()
  @IsInt()
  @Min(1)
  version?: number;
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

export class CreateCustomerDto {
  @Trim()
  @IsString()
  @MinLength(2)
  @MaxLength(160)
  name!: string;

  @Trim()
  @ToLowerCase()
  @IsEmail()
  @MaxLength(160)
  email!: string;

  @Trim()
  @IsString()
  @MinLength(2)
  @MaxLength(160)
  company!: string;

  @IsOptional()
  @Default('standard')
  @IsEnum(CUSTOMER_TIERS)
  tier: CustomerTier = 'standard';
}

export class CustomerIdParamDto {
  @IsUUID()
  id!: string;
}

export const LoginBodySchema = classToSchema(LoginDto);
export const OrderItemInputSchema = classToSchema(OrderItemInputDto);
export const CreateOrderSchema = classToSchema(CreateOrderDto);
export const UpdateOrderSchema = classToSchema(UpdateOrderDto);
export const ConfirmOrderSchema = classToSchema(ConfirmOrderDto);
export const ListOrdersQuerySchema = classToSchema(ListOrdersQueryDto);
export const OrderIdParamSchema = classToSchema(OrderIdParamDto);
export const CreateCustomerSchema = classToSchema(CreateCustomerDto);
export const CustomerIdParamSchema = classToSchema(CustomerIdParamDto);
