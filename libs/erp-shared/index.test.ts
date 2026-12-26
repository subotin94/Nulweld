import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CreateCustomerSchema,
  CreateOrderFormSchema,
  CreateOrderSchema,
  ORDER_CURRENCIES,
  ORDER_STATUSES,
  CUSTOMER_TIERS,
} from './index.ts';

test('erp-shared: exports domain constants and validates shared ERP schemas', () => {
  assert.deepEqual([...ORDER_CURRENCIES], ['EUR', 'USD']);
  assert.deepEqual([...ORDER_STATUSES], ['draft', 'confirmed', 'shipped', 'cancelled']);
  assert.deepEqual([...CUSTOMER_TIERS], ['standard', 'priority', 'enterprise']);

  const formOk = CreateOrderFormSchema.safeParse({
    orderNumber: 'ORD-2026-9999',
    customerId: '11111111-1111-4111-8111-111111111111',
    currency: 'EUR',
    sku: 'CNC-100',
    description: 'Precision Milling Head',
    quantity: '2',
    unitPrice: '450.5',
  });
  assert.equal(formOk.ok, true);

  const dtoOk = CreateOrderSchema.safeParse({
    orderNumber: 'ORD-2026-9999',
    customerId: '11111111-1111-4111-8111-111111111111',
    items: [{ sku: 'CNC-100', description: 'Precision Milling Head', quantity: 2, unitPrice: 450.5 }],
  });
  assert.equal(dtoOk.ok, true);

  const custOk = CreateCustomerSchema.safeParse({
    name: '  Ada Lovelace ',
    email: 'ADA@EXAMPLE.COM',
    company: 'Analytical Engines Ltd',
  });
  assert.equal(custOk.ok, true);
  if (custOk.ok) {
    assert.equal(custOk.data.email, 'ada@example.com');
    assert.equal(custOk.data.tier, 'standard');
  }
});
