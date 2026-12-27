import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CreateCustomerSchema,
  CreateOrderFormSchema,
  CreateOrderSchema,
  LoginBodySchema,
  MAX_ORDER_ITEM_QUANTITY,
  MAX_ORDER_ITEM_UNIT_PRICE,
  MAX_ORDER_ITEMS,
  MAX_ORDER_TOTAL_AMOUNT,
  MAX_PASSWORD_LENGTH,
  ORDER_CURRENCIES,
  ORDER_STATUSES,
  CUSTOMER_TIERS,
  UpdateOrderSchema,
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

test('erp-shared: enforces numeric upper bounds, array caps, unified minimums, password max length, and UpdateOrderDto version', () => {
  const validUuid = '11111111-1111-4111-8111-111111111111';

  // Unified minimum lengths across CreateOrderFormSchema and CreateOrderSchema
  assert.equal(
    CreateOrderSchema.safeParse({
      orderNumber: 'AB',
      customerId: validUuid,
      totalAmount: 10,
    }).ok,
    false,
    'CreateOrderSchema should require orderNumber >= 3 chars',
  );
  assert.equal(
    CreateOrderSchema.safeParse({
      orderNumber: 'ORD-1',
      customerId: validUuid,
      items: [{ sku: 'A', description: 'Valid item', quantity: 1, unitPrice: 10 }],
    }).ok,
    false,
    'OrderItemInputDto should require sku >= 2 chars',
  );
  assert.equal(
    CreateOrderSchema.safeParse({
      orderNumber: 'ORD-1',
      customerId: validUuid,
      items: [{ sku: 'AB', description: 'Hi', quantity: 1, unitPrice: 10 }],
    }).ok,
    false,
    'OrderItemInputDto should require description >= 3 chars',
  );

  // Strict upper bounds on CreateOrderSchema & OrderItemInputDto
  assert.equal(
    CreateOrderSchema.safeParse({
      orderNumber: 'ORD-BOUND-1',
      customerId: validUuid,
      items: [{ sku: 'SKU-1', description: 'Heavy unit', quantity: MAX_ORDER_ITEM_QUANTITY + 1, unitPrice: 10 }],
    }).ok,
    false,
  );
  assert.equal(
    CreateOrderSchema.safeParse({
      orderNumber: 'ORD-BOUND-2',
      customerId: validUuid,
      items: [{ sku: 'SKU-1', description: 'Expensive unit', quantity: 1, unitPrice: MAX_ORDER_ITEM_UNIT_PRICE + 1 }],
    }).ok,
    false,
  );
  assert.equal(
    CreateOrderSchema.safeParse({
      orderNumber: 'ORD-BOUND-3',
      customerId: validUuid,
      totalAmount: MAX_ORDER_TOTAL_AMOUNT + 1,
    }).ok,
    false,
  );
  assert.equal(
    CreateOrderSchema.safeParse({
      orderNumber: 'ORD-BOUND-4',
      customerId: validUuid,
      items: Array.from({ length: MAX_ORDER_ITEMS + 1 }, (_, i) => ({
        sku: `SKU-${i + 1}`,
        description: `Line item ${i + 1}`,
        quantity: 1,
        unitPrice: 1,
      })),
    }).ok,
    false,
  );

  // Mirror upper bounds in CreateOrderFormSchema
  assert.equal(
    CreateOrderFormSchema.safeParse({
      orderNumber: 'ORD-FORM-1',
      customerId: validUuid,
      currency: 'EUR',
      sku: 'SKU-1',
      description: 'Valid description',
      quantity: MAX_ORDER_ITEM_QUANTITY + 1,
      unitPrice: 10,
    }).ok,
    false,
  );
  assert.equal(
    CreateOrderFormSchema.safeParse({
      orderNumber: 'ORD-FORM-2',
      customerId: validUuid,
      currency: 'EUR',
      sku: 'SKU-1',
      description: 'Valid description',
      quantity: 1,
      unitPrice: MAX_ORDER_ITEM_UNIT_PRICE + 0.01,
    }).ok,
    false,
  );

  // LoginBodySchema max password length (128)
  assert.equal(
    LoginBodySchema.safeParse({
      email: 'admin@nulweld.dev',
      password: 'x'.repeat(MAX_PASSWORD_LENGTH),
    }).ok,
    true,
  );
  assert.equal(
    LoginBodySchema.safeParse({
      email: 'admin@nulweld.dev',
      password: 'x'.repeat(MAX_PASSWORD_LENGTH + 1),
    }).ok,
    false,
  );

  // UpdateOrderSchema optional optimistic-lock version
  const updOk = UpdateOrderSchema.safeParse({ notes: 'Updated', version: '3' });
  assert.equal(updOk.ok, true);
  if (updOk.ok) assert.equal(updOk.data.version, 3);
  assert.equal(UpdateOrderSchema.safeParse({ notes: 'Bad', version: 0 }).ok, false);
  assert.equal(UpdateOrderSchema.safeParse({ notes: 'Bad', version: 1.5 }).ok, false);
});
