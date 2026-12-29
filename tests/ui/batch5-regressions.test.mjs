import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { h, signal, render, renderToString } from '../../packages/core/index.js';
import { NcDrawer, NcDatepicker } from '../../packages/components/index.js';
import { scrollActiveOptionIntoView } from '../../packages/components/components/shared.js';
import { withMockDOM } from './_mock-dom.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

test('NcDrawer closes its native <dialog> before unmounting it, without a second onClose', async () => {
  await withMockDOM(async ({ document }) => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const isOpen = signal(true);
    let closeCalls = 0;
    render(
      h(() => h(NcDrawer, { open: isOpen, title: 'T', onClose: () => closeCalls++ }, 'body')),
      host,
    );
    const dialog = host.querySelector('dialog.nc-drawer-native');
    assert.ok(dialog && dialog.open, 'drawer dialog is open');
    const closesBefore = dialog.closeCount;

    isOpen.value = false; // parent closes the drawer programmatically
    assert.equal(host.querySelector('dialog.nc-drawer-native'), null);
    assert.equal(dialog.closeCount, closesBefore + 1, 'close() ran while the dialog was still mounted');
    assert.equal(dialog.open, false);
    assert.equal(closeCalls, 0, 'a programmatic close does not echo onClose');
    render(null, host);
  });
});

test('NcDatepicker date mode keeps the written calendar date of a zoned ISO timestamp', () => {
  const prevTz = process.env.TZ;
  try {
    for (const tz of ['America/Los_Angeles', 'Pacific/Auckland', 'UTC']) {
      process.env.TZ = tz;
      for (const value of ['2026-03-05T00:00:00.000Z', '2026-03-05T00:00:00Z', '2026-03-05T23:30:00+13:00']) {
        const html = renderToString(h(NcDatepicker, { value }));
        assert.match(html, /value="2026-03-05"/, `${value} in ${tz}`);
      }
    }
    process.env.TZ = 'America/Los_Angeles';
    assert.match(renderToString(h(NcDatepicker, { value: '2026-03-05' })), /value="2026-03-05"/);
  } finally {
    if (prevTz === undefined) delete process.env.TZ;
    else process.env.TZ = prevTz;
  }
});

test('scrollActiveOptionIntoView scrolls only the active option, with block: nearest', () => {
  const calls = [];
  const option = (cls) => ({
    nodeType: 1,
    className: cls,
    childNodes: [],
    scrollIntoView: (opts) => calls.push([cls, opts]),
  });
  const root = {
    nodeType: 1,
    className: 'nc-select-panel',
    childNodes: [option('nc-select-option'), option('nc-select-option nc-select-option-active'), option('nc-select-option')],
  };
  scrollActiveOptionIntoView(root);
  assert.deepEqual(calls, [['nc-select-option nc-select-option-active', { block: 'nearest' }]]);
  assert.doesNotThrow(() => scrollActiveOptionIntoView(null));
  assert.doesNotThrow(() => scrollActiveOptionIntoView({ nodeType: 1, childNodes: [] }));
});

test('no stylesheet keeps a permanent will-change: transform (it traps position: fixed overlays)', () => {
  const dir = path.join(ROOT, 'packages/styles');
  const files = ['components.css', 'bridge.css', 'nulweld-styles.css', ...fs.readdirSync(path.join(dir, 'components')).map((f) => `components/${f}`)];
  for (const file of files) {
    assert.ok(!/will-change:\s*transform/.test(fs.readFileSync(path.join(dir, file), 'utf8')), file);
  }
});
