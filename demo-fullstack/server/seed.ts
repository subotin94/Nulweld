import { eq, type DataSource } from '../../packages/orm/index.js';
import { PasswordService } from '../../packages/server/index.js';
import {
  ADMIN_PERMISSIONS,
  CustomerEntity,
  OrderEntity,
  OrderItemEntity,
  UserEntity,
  VIEWER_PERMISSIONS,
} from './entities.ts';

export const DEMO_CREDENTIALS = Object.freeze({
  admin: Object.freeze({
    email: 'admin@nulweld.dev',
    password: 'Admin123!',
    fullName: 'Elena Lindqvist',
    role: 'ADMIN' as const,
    permissions: [...ADMIN_PERMISSIONS],
  }),
  viewer: Object.freeze({
    email: 'viewer@nulweld.dev',
    password: 'Viewer123!',
    fullName: 'Marcus Weber',
    role: 'VIEWER' as const,
    permissions: [...VIEWER_PERMISSIONS],
  }),
});

const SEED_CUSTOMERS = [
  {
    name: 'Astrid Lindholm',
    email: 'procurement@nordic-precision.example',
    company: 'Nordic Precision GmbH',
    tier: 'enterprise' as const,
  },
  {
    name: 'Lukas Brenner',
    email: 'ops@helios-photonics.example',
    company: 'Helios Photonics AG',
    tier: 'priority' as const,
  },
  {
    name: 'Ivana Kovac',
    email: 'supply@adriatic-marine.example',
    company: 'Adriatic Marine Systems',
    tier: 'standard' as const,
  },
];

const SEED_ORDERS = [
  {
    orderNumber: 'ORD-2026-1001',
    customerEmail: 'procurement@nordic-precision.example',
    status: 'draft' as const,
    currency: 'EUR' as const,
    notes: 'Precision CNC spindle assemblies — awaiting quality sign-off',
    items: [
      { sku: 'CNC-SP-400', description: 'High-Torque Ceramic Spindle 400mm', quantity: 2, unitPrice: '1850.00' },
      { sku: 'ENC-OPT-24', description: '24-Bit Optical Rotary Encoder', quantity: 4, unitPrice: '320.00' },
    ],
  },
  {
    orderNumber: 'ORD-2026-1002',
    customerEmail: 'ops@helios-photonics.example',
    status: 'confirmed' as const,
    currency: 'EUR' as const,
    notes: 'Cleanroom laser calibration kit — scheduled for dispatch',
    items: [
      { sku: 'OPT-MIR-99', description: 'Dielectric Beam Steering Mirror', quantity: 6, unitPrice: '410.00' },
      { sku: 'CTRL-PID-02', description: 'Dual-Axis Thermal PID Controller', quantity: 1, unitPrice: '1490.00' },
    ],
  },
  {
    orderNumber: 'ORD-2026-1003',
    customerEmail: 'supply@adriatic-marine.example',
    status: 'draft' as const,
    currency: 'USD' as const,
    notes: 'Marine-grade telemetry gateway bundle',
    items: [
      { sku: 'MAR-GW-800', description: 'IP68 Telemetry Edge Gateway', quantity: 3, unitPrice: '790.00' },
      { sku: 'SEN-PRES-12', description: 'Titanium Hydrostatic Sensor', quantity: 3, unitPrice: '280.00' },
    ],
  },
];

export interface SeedResult {
  usersCreated: number;
  customersCreated: number;
  ordersCreated: number;
  totalUsers: number;
  totalCustomers: number;
  totalOrders: number;
}

function computeOrderTotal(items: Array<{ quantity: number; unitPrice: string }>): string {
  let sum = 0;
  for (const item of items) {
    sum += Number(item.quantity) * Number(item.unitPrice);
  }
  return sum.toFixed(2);
}

/**
 * Idempotently seed demo users (using `PasswordService` scrypt hashing), customers,
 * and initial orders with line items. Safe to invoke on every server boot.
 */
export async function seedDemoDatabase(
  dataSource: DataSource,
  passwordService: PasswordService = new PasswordService(),
): Promise<SeedResult> {
  if (process.env.NODE_ENV === 'production') {
    throw new Error('seedDemoDatabase() is strictly disabled when NODE_ENV === "production".');
  }
  const usersRepo = dataSource.getRepository(UserEntity);
  const customersRepo = dataSource.getRepository(CustomerEntity);
  const ordersRepo = dataSource.getRepository(OrderEntity);
  const itemsRepo = dataSource.getRepository(OrderItemEntity);

  let usersCreated = 0;
  let customersCreated = 0;
  let ordersCreated = 0;

  // 1. Seed demo users (Admin + Viewer)
  for (const persona of [DEMO_CREDENTIALS.admin, DEMO_CREDENTIALS.viewer]) {
    const existing = await usersRepo.findOneBy({ email: eq(persona.email) });
    if (!existing) {
      const passwordHash = await passwordService.hash(persona.password);
      await usersRepo.insert({
        email: persona.email,
        fullName: persona.fullName,
        role: persona.role,
        permissions: [...persona.permissions],
        passwordHash,
        active: true,
      });
      usersCreated += 1;
    }
  }

  // 2. Seed demo customers
  const customerIdByEmail = new Map<string, string>();
  for (const seedCustomer of SEED_CUSTOMERS) {
    let customer = await customersRepo.findOne({
      where: { email: eq(seedCustomer.email) },
      withDeleted: true,
    });
    if (!customer) {
      customer = await customersRepo.insert(seedCustomer);
      customersCreated += 1;
    }
    customerIdByEmail.set(seedCustomer.email, customer.id);
  }

  // 3. Seed demo orders & items
  for (const seedOrder of SEED_ORDERS) {
    const existingOrder = await ordersRepo.findOne({
      where: { orderNumber: eq(seedOrder.orderNumber) },
      withDeleted: true,
    });
    if (existingOrder) continue;

    const customerId = customerIdByEmail.get(seedOrder.customerEmail);
    if (!customerId) continue;

    const totalAmount = computeOrderTotal(seedOrder.items);
    await dataSource.transaction(async () => {
      const created = await ordersRepo.insert({
        orderNumber: seedOrder.orderNumber,
        customerId,
        status: seedOrder.status,
        totalAmount,
        currency: seedOrder.currency,
        notes: seedOrder.notes,
      });
      for (const item of seedOrder.items) {
        await itemsRepo.insert({
          orderId: created.id,
          sku: item.sku,
          description: item.description,
          quantity: item.quantity,
          unitPrice: item.unitPrice,
        });
      }
    });
    ordersCreated += 1;
  }

  const [totalUsers, totalCustomers, totalOrders] = await Promise.all([
    usersRepo.count(),
    customersRepo.count({ withDeleted: true }),
    ordersRepo.count({ withDeleted: true }),
  ]);

  return {
    usersCreated,
    customersCreated,
    ordersCreated,
    totalUsers,
    totalCustomers,
    totalOrders,
  };
}

export const demoSeeder = {
  name: 'DemoFullstackSeeder',
  run: async (ctxOrDataSource: DataSource | { dataSource: DataSource }) => {
    const ds =
      ctxOrDataSource && typeof ctxOrDataSource === 'object' && 'dataSource' in ctxOrDataSource
        ? ctxOrDataSource.dataSource
        : ctxOrDataSource;
    return seedDemoDatabase(ds);
  },
};

export default demoSeeder;
