import test from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '@nulweld/web';
import { nulweldUI } from '@nulweld/ui';
import { FullstackApp } from './app.tsx';
import { CreateOrderFormSchema } from './api.ts';

test('erp-web: renders FullstackApp SSR shell and re-exports @workspace/erp-shared form schema', () => {
  const html = createApp(FullstackApp)
    .use(nulweldUI({ theme: 'default' }))
    .renderToString({ ssrState: { initialPath: '/' } });
  assert.ok(html.includes('Nulweld'), 'Expected rendered SSR markup from FullstackApp');

  const res = CreateOrderFormSchema.safeParse({
    orderNumber: 'ORD-2026-2001',
    customerId: '11111111-1111-4111-8111-111111111111',
    currency: 'USD',
    sku: 'SKU-42',
    description: 'Precision Servo',
    quantity: 3,
    unitPrice: 99.5,
  });
  assert.equal(res.ok, true);
});
