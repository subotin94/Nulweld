import {
  Entity,
  PrimaryGeneratedColumn,
  PrimaryColumn,
  Column,
  CreateDateColumn,
  UpdateDateColumn,
  DeleteDateColumn,
  VersionColumn,
  Index,
  Unique,
  ManyToOne,
  OneToMany,
  OneToOne,
  ManyToMany,
  JoinColumn,
  JoinTable,
  col,
} from '../../packages/orm/index.js';

export class AuditedBaseEntity {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @CreateDateColumn()
  createdAt!: Date;

  @UpdateDateColumn()
  updatedAt!: Date;

  @DeleteDateColumn()
  deletedAt!: Date | null;

  @VersionColumn()
  version!: number;
}

@Entity('customers')
@Index('idx_customers_country_name', ['country', 'name'])
export class CustomerEntity extends AuditedBaseEntity {
  @Column('varchar', { length: 120 })
  name!: string;

  @Unique('uq_customers_email')
  @Column('varchar', { length: 180 })
  email!: string;

  @Index()
  @Column('varchar', { length: 2, default: 'DE' })
  country!: string;

  @OneToMany(() => OrderEntity, (order: OrderEntity) => order.customer)
  orders!: OrderEntity[];

  @OneToOne(() => ProfileEntity, (profile: ProfileEntity) => profile.customer)
  profile!: ProfileEntity | null;
}

@Entity('profiles')
export class ProfileEntity {
  @PrimaryGeneratedColumn('increment')
  id!: number;

  @Column('text', { nullable: true })
  bio!: string | null;

  @JoinColumn({ name: 'customer_id' })
  @OneToOne(() => CustomerEntity, (c: CustomerEntity) => c.profile, { onDelete: 'CASCADE' })
  customer!: CustomerEntity;
}

@Entity('tags')
export class TagEntity {
  @PrimaryGeneratedColumn('increment')
  id!: number;

  @Unique()
  @Column('varchar', { length: 64 })
  slug!: string;

  @ManyToMany(() => OrderEntity, (o: OrderEntity) => o.tags)
  orders!: OrderEntity[];
}

@Entity('orders')
@Index(['customerId', 'status'])
export class OrderEntity extends AuditedBaseEntity {
  @Column('varchar', { length: 32 })
  orderNumber!: string;

  @Column(col.varchar(24).default('draft'))
  status!: string;

  @Column('decimal', { precision: 12, scale: 2, default: 0 })
  totalAmount!: number;

  @Column('uuid')
  customerId!: string;

  @ManyToOne(() => CustomerEntity, (c: CustomerEntity) => c.orders, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'customer_id' })
  customer!: CustomerEntity;

  @OneToMany(() => OrderItemEntity, (item: OrderItemEntity) => item.order)
  items!: OrderItemEntity[];

  @ManyToMany(() => TagEntity, (tag: TagEntity) => tag.orders, { cascade: ['insert', 'update'] })
  @JoinTable({ name: 'order_tags', joinColumn: 'order_id', inverseJoinColumn: 'tag_id' })
  tags!: TagEntity[];
}

@Entity('order_items')
export class OrderItemEntity {
  @PrimaryGeneratedColumn('increment')
  id!: number;

  @Column('varchar', { length: 64 })
  sku!: string;

  @Column('int', { default: 1 })
  qty!: number;

  @Column('decimal', { precision: 10, scale: 2 })
  unitPrice!: number;

  @ManyToOne(() => OrderEntity, (o: OrderEntity) => o.items, { onDelete: 'CASCADE' })
  @JoinColumn('order_id')
  order!: OrderEntity;
}

@Entity('tenant_codes')
@Unique('uq_tenant_code', ['tenantId', 'code'])
export class TenantCodeEntity {
  @PrimaryColumn('varchar', { length: 64 })
  codeKey!: string;

  @Column('varchar', { length: 32 })
  tenantId!: string;

  @Column('varchar', { length: 32 })
  code!: string;

  @Column
  label!: string;
}
