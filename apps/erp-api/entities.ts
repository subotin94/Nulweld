import {
  Column,
  CreateDateColumn,
  DeleteDateColumn,
  Entity,
  Index,
  ManyToOne,
  OneToMany,
  PrimaryGeneratedColumn,
  UpdateDateColumn,
  VersionColumn,
} from '@nulweld/orm';
import {
  ADMIN_PERMISSIONS,
  CUSTOMER_TIERS,
  ORDER_CURRENCIES,
  ORDER_STATUSES,
  USER_ROLES,
  VIEWER_PERMISSIONS,
  type CustomerTier,
  type OrderCurrency,
  type OrderStatus,
  type UserRole,
} from '@workspace/erp-shared';

export {
  ADMIN_PERMISSIONS,
  CUSTOMER_TIERS,
  ORDER_CURRENCIES,
  ORDER_STATUSES,
  USER_ROLES,
  VIEWER_PERMISSIONS,
  type CustomerTier,
  type OrderCurrency,
  type OrderStatus,
  type UserRole,
};

@Entity({ name: 'User', table: 'users' })
@Index('idx_users_role', ['role'])
export class UserEntity {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column('varchar', { length: 160, nullable: false, unique: true })
  email!: string;

  @Column('varchar', { length: 160, nullable: false })
  fullName!: string;

  @Column({ type: 'enum', enum: USER_ROLES, default: 'VIEWER' })
  role!: UserRole;

  @Column({ type: 'json', default: () => [] })
  permissions!: string[];

  @Column('varchar', { length: 255, nullable: false, select: false })
  passwordHash!: string;

  @Column({ type: 'boolean', default: true })
  active!: boolean;

  @CreateDateColumn()
  createdAt!: Date;

  @UpdateDateColumn()
  updatedAt!: Date;
}

@Entity({ name: 'Customer', table: 'customers' })
@Index('idx_customers_tier', ['tier'])
export class CustomerEntity {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column('varchar', { length: 160, nullable: false })
  name!: string;

  @Column('varchar', { length: 160, nullable: false, unique: true })
  email!: string;

  @Column('varchar', { length: 160, nullable: false })
  company!: string;

  @Column({ type: 'enum', enum: CUSTOMER_TIERS, default: 'standard' })
  tier!: CustomerTier;

  @CreateDateColumn()
  createdAt!: Date;

  @UpdateDateColumn()
  updatedAt!: Date;

  @DeleteDateColumn()
  deletedAt!: Date | null;

  @OneToMany(() => OrderEntity, (order: OrderEntity) => order.customer)
  orders?: OrderEntity[];
}

@Entity({ name: 'Order', table: 'orders' })
@Index('idx_orders_status', ['status'])
@Index('idx_orders_customer', ['customerId'])
export class OrderEntity {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column('varchar', { length: 64, nullable: false, unique: true })
  orderNumber!: string;

  @Column({ type: 'enum', enum: ORDER_STATUSES, default: 'draft' })
  status!: OrderStatus;

  @Column({ type: 'decimal', precision: 12, scale: 2, default: '0.00' })
  totalAmount!: string;

  @Column({ type: 'enum', enum: ORDER_CURRENCIES, default: 'EUR' })
  currency!: OrderCurrency;

  @Column('text', { nullable: true })
  notes!: string | null;

  @VersionColumn()
  version!: number;

  @CreateDateColumn()
  createdAt!: Date;

  @UpdateDateColumn()
  updatedAt!: Date;

  @DeleteDateColumn()
  deletedAt!: Date | null;

  customerId!: string;

  @ManyToOne(() => CustomerEntity, {
    foreignKey: 'customerId',
    onDelete: 'RESTRICT',
    nullable: false,
  })
  customer?: CustomerEntity;

  @OneToMany(() => OrderItemEntity, (item: OrderItemEntity) => item.order, {
    cascade: ['insert', 'update'],
  })
  items?: OrderItemEntity[];
}

@Entity({ name: 'OrderItem', table: 'order_items' })
@Index('idx_order_items_order', ['orderId'])
export class OrderItemEntity {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column('varchar', { length: 64, nullable: false })
  sku!: string;

  @Column('varchar', { length: 200, nullable: false })
  description!: string;

  @Column({ type: 'int', default: 1 })
  quantity!: number;

  @Column({ type: 'decimal', precision: 12, scale: 2, default: '0.00' })
  unitPrice!: string;

  @CreateDateColumn()
  createdAt!: Date;

  orderId!: string;

  @ManyToOne(() => OrderEntity, {
    foreignKey: 'orderId',
    onDelete: 'CASCADE',
    nullable: false,
  })
  order?: OrderEntity;
}

export const DEMO_ENTITIES = [
  UserEntity,
  CustomerEntity,
  OrderEntity,
  OrderItemEntity,
];

export type User = UserEntity;
export type Customer = CustomerEntity;
export type Order = OrderEntity;
export type OrderItem = OrderItemEntity;
