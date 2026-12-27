import test from 'node:test';
import assert from 'node:assert/strict';

import { h, signal, render, renderToString, hydrate } from '../../packages/core/index.js';
import { createDialogService, createToastService } from '../../packages/ui/services.js';
import { createMockDOM, parseSsrHtmlInto } from './_mock-dom.mjs';
import {
  RcField,
  RcInput,
  RcSelect,
  RcOption,
  RcCheckbox,
  RcToggle,
  RcRadioGroup,
  RcRadioButton,
  RcSlider,
  RcTabs,
  RcTab,
  RcAccordion,
  RcAccordionItem,
  RcTable,
  RcPaginator,
  buildPages,
  RcDialogHost,
  RcToastHost,
  RcMenu,
  RcMenuItem,
  RcMenuSeparator,
} from '../../packages/ui/form-data-components.js';

async function flush() {
  await Promise.resolve();
  await Promise.resolve();
}

// ---------------------------------------------------------------------------
// 1 & 2. RcField & RcInput
// ---------------------------------------------------------------------------

test('RcField & RcInput render 1:1 Resolve classes, rcInput attribute, textarea, and focus state', async () => {
  const ssr = renderToString(
    h(
      RcField,
      { label: 'Order Notes', forId: 'notes', required: true, hint: 'Optional internal note' },
      h(RcInput, { id: 'notes', multiline: true, rows: 3, value: 'Fragile', status: 'warning', size: 'lg' }),
    ),
  );

  assert.ok(ssr.includes('class="rc-field"'));
  assert.ok(ssr.includes('class="rc-field-label"'));
  assert.ok(ssr.includes('class="rc-field-required"'));
  assert.ok(ssr.includes('class="rc-field-hint"'));
  assert.ok(ssr.includes('<textarea'));
  assert.ok(ssr.includes('rcInput=""'));
  assert.ok(ssr.includes('rc-input rc-input-lg rc-input-warning rc-input-textarea'));
  assert.ok(ssr.includes('Fragile'));

  const errSsr = renderToString(
    h(
      RcField,
      { label: 'Customer', error: 'Customer is required' },
      h(RcInput, { value: '', status: 'danger', size: 'sm' }),
    ),
  );
  assert.ok(errSsr.includes('class="rc-field-error"'));
  assert.ok(errSsr.includes('aria-invalid="true"'));
  assert.ok(errSsr.includes('rc-input rc-input-sm rc-input-danger'));

  // Interactive focus class toggle
  const { doc, root } = createMockDOM();
  const prevDoc = globalThis.document;
  globalThis.document = doc;
  try {
    render(h(RcInput, { placeholder: 'Search' }), root);
    const input = root.findOne((el) => el.tagName === 'INPUT');
    assert.ok(input);
    assert.ok(!input.className.includes('rc-input-focused'));
    input.dispatchEvent({ type: 'focus' });
    await flush();
    assert.ok(input.className.includes('rc-input-focused'));
    input.dispatchEvent({ type: 'blur' });
    await flush();
    assert.ok(!input.className.includes('rc-input-focused'));
  } finally {
    render(null, root);
    globalThis.document = prevDoc;
  }
});

// ---------------------------------------------------------------------------
// 3. RcSelect & RcOption
// ---------------------------------------------------------------------------

test('RcSelect renders <rc-select>, handles dropdown open/search/select/outside-click & empty option', async () => {
  const ssr = renderToString(
    h(RcSelect, {
      value: '',
      size: 'sm',
      status: 'success',
      options: [
        { value: '', label: 'All Statuses' },
        { value: 'open', label: 'Open' },
      ],
    }),
  );
  assert.ok(ssr.includes('<rc-select'));
  assert.ok(ssr.includes('rc-select rc-select-sm rc-select-success'));
  assert.ok(ssr.includes('All Statuses'));
  assert.ok(!ssr.includes('rc-select-placeholder'), 'explicit empty-string option should display as selected');

  // Interactive open, search filter, click selection, and outside-click close
  const { doc, root } = createMockDOM();
  const prevDoc = globalThis.document;
  globalThis.document = doc;
  try {
    const selected = signal('en');
    const calls = [];
    const App = () =>
      h(
        RcSelect,
        {
          value: selected.value,
          searchable: true,
          onChange: (val, evt) => {
            calls.push({ val, hasEvent: Boolean(evt) });
            selected.value = val;
          },
        },
        h(RcOption, { value: 'en' }, 'English'),
        h(RcOption, { value: 'de' }, 'Deutsch'),
        h(RcOption, { value: 'hr', disabled: true }, 'Hrvatski'),
      );

    render(h(App, null), root);
    const selectHost = root.findOne((el) => el.className.includes('rc-select-host'));
    const selectEl = root.findOne((el) => el.tagName === 'RC-SELECT');
    assert.ok(selectHost && selectEl);
    assert.equal(selectHost.findOne((el) => el.className.includes('rc-select-panel')), null);

    // Open dropdown
    selectEl.dispatchEvent({ type: 'click' });
    await flush();
    const panel = selectHost.findOne((el) => el.className.includes('rc-select-panel'));
    assert.ok(panel && panel.className.includes('rc-select-overlay-panel'), 'clicking <rc-select> should open .rc-select-panel.rc-select-overlay-panel');
    assert.equal(selectEl.getAttribute('aria-expanded'), 'true');

    // Filter with search input
    const searchInput = selectHost.findOne((el) => el.className.includes('rc-select-search-input'));
    assert.ok(searchInput);
    searchInput.value = 'deu';
    searchInput.dispatchEvent({ type: 'input', target: searchInput });
    await flush();
    const opts = selectHost.findAll((el) => el.className.includes('rc-select-option') && el.getAttribute('role') === 'option');
    assert.equal(opts.length, 1);
    assert.ok(opts[0].textContent.includes('Deutsch'));

    // Select filtered option
    opts[0].dispatchEvent({ type: 'click' });
    await flush();
    assert.equal(calls.length, 1);
    assert.equal(calls[0].val, 'de');
    assert.equal(calls[0].hasEvent, true);
    assert.equal(selectHost.findOne((el) => el.className.includes('rc-select-panel')), null, 'panel closes after selection');

    // Reopen and close via outside mousedown
    selectEl.dispatchEvent({ type: 'click' });
    await flush();
    assert.ok(selectHost.findOne((el) => el.className.includes('rc-select-panel')));
    doc.dispatchDocEvent({ type: 'mousedown', target: doc.body });
    await flush();
    assert.equal(selectHost.findOne((el) => el.className.includes('rc-select-panel')), null);
  } finally {
    render(null, root);
    globalThis.document = prevDoc;
  }
});

// ---------------------------------------------------------------------------
// 4 & 5. RcCheckbox & RcToggle
// ---------------------------------------------------------------------------

test('RcCheckbox & RcToggle match 1:1 tags/classes and fire onChange(checked, event)', async () => {
  const cbChecked = renderToString(
    h(RcCheckbox, { checked: true, status: 'success', size: 'lg', label: 'Agree', labelPosition: 'left' }),
  );
  assert.ok(cbChecked.includes('<rc-checkbox'));
  assert.ok(cbChecked.includes('rc-checkbox rc-checkbox-lg rc-checkbox-checked rc-checkbox-success rc-checkbox-label-left'));
  assert.ok(cbChecked.includes('rc-checkbox-icon'));
  assert.ok(cbChecked.includes('Agree'));

  const cbIndet = renderToString(h(RcCheckbox, { checked: false, indeterminate: true, label: 'Select all' }));
  assert.ok(cbIndet.includes('rc-checkbox-indeterminate'));
  assert.ok(cbIndet.includes('M2 5H8'));

  const { doc, root } = createMockDOM();
  const prevDoc = globalThis.document;
  globalThis.document = doc;
  try {
    const toggleVal = signal(false);
    const cbVal = signal(false);
    const log = [];

    const App = () =>
      h(
        'div',
        null,
        h(RcCheckbox, {
          checked: cbVal.value,
          label: 'Terms',
          onChange: (v) => {
            log.push(['cb', v]);
            cbVal.value = v;
          },
        }),
        h(RcToggle, {
          checked: toggleVal.value,
          size: 'sm',
          label: 'Auto-sync',
          onChange: (v) => {
            log.push(['toggle', v]);
            toggleVal.value = v;
          },
        }),
      );

    render(h(App, null), root);

    const cbInput = root.findOne((el) => el.className.includes('rc-checkbox-input'));
    cbInput.checked = true;
    cbInput.dispatchEvent({ type: 'change', target: cbInput });
    await flush();

    const toggleEl = root.findOne((el) => el.tagName === 'RC-TOGGLE');
    assert.equal(toggleEl.getAttribute('role'), 'switch');
    assert.equal(toggleEl.getAttribute('aria-checked'), 'false');
    toggleEl.dispatchEvent({ type: 'click' });
    await flush();
    assert.equal(toggleEl.getAttribute('aria-checked'), 'true');
    assert.ok(toggleEl.className.includes('rc-toggle-checked'));

    // Space key toggles back to false
    toggleEl.dispatchEvent({ type: 'keydown', key: ' ' });
    await flush();
    assert.equal(toggleEl.getAttribute('aria-checked'), 'false');

    assert.deepEqual(log, [
      ['cb', true],
      ['toggle', true],
      ['toggle', false],
    ]);
  } finally {
    render(null, root);
    globalThis.document = prevDoc;
  }
});

// ---------------------------------------------------------------------------
// 6 & 7. RcRadioGroup / RcRadioButton & RcSlider
// ---------------------------------------------------------------------------

test('RcRadioGroup/RcRadioButton & RcSlider render 1:1 DOM and handle interaction', async () => {
  const { doc, root } = createMockDOM();
  const prevDoc = globalThis.document;
  globalThis.document = doc;
  try {
    const plan = signal('pro');
    const volume = signal(40);

    const App = () =>
      h(
        'div',
        null,
        h(RcRadioGroup, {
          name: 'plan',
          size: 'sm',
          value: plan.value,
          options: [
            { value: 'free', label: 'Free' },
            { value: 'pro', label: 'Pro' },
            { value: 'enterprise', label: 'Enterprise', disabled: true },
          ],
          onChange: (v) => {
            plan.value = v;
          },
        }),
        h(RcSlider, {
          value: volume.value,
          min: 0,
          max: 100,
          step: 20,
          showValue: true,
          showTicks: true,
          unit: '%',
          status: 'success',
          onChange: (v) => {
            volume.value = v;
          },
        }),
      );

    render(h(App, null), root);

    const radios = root.findAll((el) => el.tagName === 'RC-RADIO-BUTTON');
    assert.equal(radios.length, 3);
    assert.ok(radios[1].className.includes('rc-radio-button-checked'));
    assert.ok(radios[2].className.includes('rc-radio-button-disabled'));

    // Disabled radio click does nothing
    radios[2].dispatchEvent({ type: 'click' });
    await flush();
    assert.equal(plan.value, 'pro');

    // Enabled radio click selects 'free'
    radios[0].dispatchEvent({ type: 'click' });
    await flush();
    assert.equal(plan.value, 'free');
    assert.ok(radios[0].className.includes('rc-radio-button-checked'));

    // Slider structure & clamping
    const slider = root.findOne((el) => el.className.includes('rc-slider'));
    assert.ok(slider.className.includes('rc-slider-success'));
    assert.ok(slider.textContent.includes('40%'));
    const ticks = slider.findAll((el) => el.className.includes('rc-slider-tick') && !el.className.includes('rc-slider-ticks'));
    assert.equal(ticks.length, 6);

    const rangeInput = slider.findOne((el) => el.className.includes('rc-slider-input'));
    rangeInput.value = '80';
    rangeInput.dispatchEvent({ type: 'input', target: rangeInput });
    await flush();
    assert.equal(volume.value, 80);
    assert.ok(slider.textContent.includes('80%'));
  } finally {
    render(null, root);
    globalThis.document = prevDoc;
  }
});

// ---------------------------------------------------------------------------
// 8 & 9. RcTabs / RcTab & RcAccordion / RcAccordionItem
// ---------------------------------------------------------------------------

test('RcTabs/RcTab and RcAccordion/RcAccordionItem match Resolve DOM and manage state', async () => {
  const { doc, root } = createMockDOM();
  const prevDoc = globalThis.document;
  globalThis.document = doc;
  try {
    const tabChanges = [];
    const App = () =>
      h(
        'div',
        null,
        h(
          RcTabs,
          { size: 'sm', onChange: (id) => tabChanges.push(id) },
          h(RcTab, { id: 'a', label: 'Alpha', status: 'primary' }, 'Alpha Panel'),
          h(RcTab, { id: 'b', label: 'Beta', disabled: true }, 'Beta Panel'),
          h(RcTab, { id: 'c', label: 'Gamma', status: 'success' }, 'Gamma Panel'),
        ),
        h(RcAccordion, {
          variant: 'filled',
          items: [
            { id: 's1', title: 'Section 1', content: 'Body 1', expanded: true },
            { id: 's2', title: 'Section 2', content: 'Body 2' },
          ],
        }),
      );

    render(h(App, null), root);

    // Tabs keyboard nav skips disabled 'b' -> lands on 'c'
    const tabButtons = root.findAll((el) => el.getAttribute('role') === 'tab');
    assert.equal(tabButtons.length, 3);
    assert.ok(tabButtons[0].className.includes('rc-tabs-tab-active'));
    tabButtons[0].dispatchEvent({ type: 'keydown', key: 'ArrowRight' });
    await flush();
    assert.deepEqual(tabChanges, ['c']);
    assert.ok(root.textContent.includes('Gamma Panel'));

    // Accordion single-open collapses s1 when s2 opens
    const acc = root.findOne((el) => el.className.includes('rc-accordion'));
    assert.ok(acc.className.includes('rc-accordion-filled'));
    const items = acc.findAll((el) => el.tagName === 'RC-ACCORDION-ITEM');
    assert.equal(items.length, 2);
    assert.ok(items[0].className.includes('rc-accordion-item-expanded'));
    assert.ok(!items[1].className.includes('rc-accordion-item-expanded'));
    assert.ok(items[0].findOne((el) => el.className === 'rc-accordion-inner'));

    const header2 = items[1].findOne((el) => el.className === 'rc-accordion-header');
    header2.dispatchEvent({ type: 'click' });
    await flush();
    assert.ok(!items[0].className.includes('rc-accordion-item-expanded'));
    assert.ok(items[1].className.includes('rc-accordion-item-expanded'));
  } finally {
    render(null, root);
    globalThis.document = prevDoc;
  }
});

// ---------------------------------------------------------------------------
// 10 & 11. RcTable & RcPaginator
// ---------------------------------------------------------------------------

test('RcTable renders <table rcTable> with sort SVGs, and RcPaginator handles page math & clicks', async () => {
  assert.deepEqual(buildPages(0, 1, 7), [1]);
  assert.deepEqual(buildPages(0, 5, 7), [1, 2, 3, 4, 5]);
  assert.deepEqual(buildPages(5, 12, 7), [1, '...', 5, 6, 7, '...', 12]);

  const { doc, root } = createMockDOM();
  const prevDoc = globalThis.document;
  globalThis.document = doc;
  try {
    const sorts = [];
    const clickedRows = [];
    const pageEvents = [];

    render(
      h(
        'div',
        null,
        h(RcTable, {
          columns: [
            { key: 'id', label: 'ID', sortable: true },
            { key: 'total', label: 'Total', align: 'right', render: (r) => `$${r.total}` },
          ],
          rows: [{ id: 'ORD-1', total: 120 }],
          sortKey: 'id',
          sortDir: 'asc',
          onSort: (k, d) => sorts.push([k, d]),
          onRowClick: (r) => clickedRows.push(r.id),
        }),
        h(RcPaginator, {
          length: 95,
          pageIndex: 1,
          pageSize: 10,
          pageSizeOptions: [10, 25, 50],
          onPageChange: (ev) => pageEvents.push(ev),
        }),
      ),
      root,
    );

    const table = root.findOne((el) => el.tagName === 'TABLE');
    assert.ok(table.hasAttribute('rcTable'));
    assert.ok(table.className.includes('rc-table'));

    const th = table.findOne((el) => el.className.includes('rc-sort-header'));
    assert.equal(th.getAttribute('role'), null, 'sortable <th> must preserve native columnheader role (no role="button")');
    assert.equal(th.getAttribute('aria-sort'), 'ascending');
    const sortBtn = th.findOne((el) => el.tagName === 'BUTTON');
    assert.ok(sortBtn && sortBtn.className.includes('rc-sort-header-btn'));
    assert.ok(sortBtn.findOne((el) => el.localName === 'svg'), 'sortable header button renders Resolve SVG arrow');
    sortBtn.dispatchEvent({ type: 'click' });
    assert.deepEqual(sorts, [['id', 'desc']]);

    const row = table.findOne((el) => el.className.includes('rc-row'));
    row.dispatchEvent({ type: 'click' });
    assert.deepEqual(clickedRows, ['ORD-1']);

    const paginator = root.findOne((el) => el.tagName === 'RC-PAGINATOR');
    assert.ok(paginator.textContent.includes('11 \u2013 20 of 95'));
    const nextBtn = paginator.findOne((el) => el.getAttribute('aria-label') === 'Next page');
    assert.ok(nextBtn.hasAttribute('rcButton'));
    nextBtn.dispatchEvent({ type: 'click' });
    assert.deepEqual(pageEvents, [{ pageIndex: 2, previousPageIndex: 1, pageSize: 10, length: 95 }]);
  } finally {
    render(null, root);
    globalThis.document = prevDoc;
  }
});

// ---------------------------------------------------------------------------
// 12, 13 & 14. RcDialogHost, RcToastHost & RcMenu
// ---------------------------------------------------------------------------

test('RcDialogHost, RcToastHost, and RcMenu match Resolve tags/classes and handle lifecycle', async () => {
  const { doc, root } = createMockDOM();
  const prevDoc = globalThis.document;
  globalThis.document = doc;
  try {
    const dialogSvc = createDialogService();
    const toastSvc = createToastService();
    const menuActions = [];

    const App = () =>
      h(
        'div',
        null,
        h(RcMenu, {
          trigger: h('button', { type: 'button' }, 'Actions'),
          items: [
            { label: 'Orders', icon: 'file-text', onClick: () => menuActions.push('edit') },
            { separator: true },
            { label: 'Layers', icon: 'layers', danger: true, onClick: () => menuActions.push('delete') },
            { label: 'Theme', icon: 'moon', disabled: true, onClick: () => menuActions.push('nope') },
          ],
        }),
        h(RcDialogHost, { service: dialogSvc }),
        h(RcToastHost, { service: toastSvc }),
      );

    render(h(App, null), root);

    // 1) Dialog confirm lifecycle
    const confirmPromise = dialogSvc.confirm({
      title: 'Delete Order',
      message: 'Are you sure?',
      confirmText: 'Delete',
      cancelText: 'Cancel',
      status: 'danger',
    });
    await flush();

    const dialogEl = root.findOne((el) => el.tagName === 'DIALOG');
    assert.ok(dialogEl && dialogEl.modalOpened && dialogEl.className.includes('rc-dialog-native'), 'native <dialog class="rc-dialog-native"> must invoke showModal()');
    const containerEl = dialogEl.findOne((el) => el.tagName === 'RC-DIALOG-CONTAINER');
    assert.ok(containerEl && containerEl.className.includes('rc-dialog'));
    assert.ok(containerEl.findOne((el) => el.hasAttribute('rcDialogTitle')));
    assert.ok(containerEl.findOne((el) => el.hasAttribute('rcDialogContent')));
    assert.ok(containerEl.findOne((el) => el.hasAttribute('rcDialogActions')));

    const deleteBtn = containerEl.findAll((el) => el.tagName === 'BUTTON').find((b) => b.textContent === 'Delete');
    assert.ok(deleteBtn && deleteBtn.hasAttribute('rcButton'));
    deleteBtn.dispatchEvent({ type: 'click' });
    await flush();
    assert.equal(await confirmPromise, true);
    assert.equal(root.findOne((el) => el.tagName === 'DIALOG'), null);

    // 2) Toast display & dismiss
    toastSvc.show({ title: 'Saved', message: 'Order created', status: 'success', durationMs: 0 });
    await flush();
    const toastContainer = root.findOne((el) => el.tagName === 'RC-TOAST-CONTAINER');
    assert.ok(toastContainer);
    const toastCard = toastContainer.findOne((el) => el.className.includes('rc-toast-success'));
    assert.ok(toastCard);
    const closeToastBtn = toastCard.findOne((el) => el.className.includes('rc-toast-close'));
    closeToastBtn.dispatchEvent({ type: 'click' });
    await flush();
    assert.equal(toastContainer.findOne((el) => el.tagName === 'RC-TOAST'), null);

    // 3) Menu open, click item -> fires callback & closes panel
    const trigger = root.findOne((el) => el.className.includes('rc-menu-trigger'));
    trigger.dispatchEvent({ type: 'click' });
    await flush();
    const menuPanel = root.findOne((el) => el.className.includes('rc-menu-panel'));
    assert.ok(menuPanel && menuPanel.className.includes('rc-menu-overlay'));
    assert.ok(menuPanel.findOne((el) => el.tagName === 'RC-MENU-SEPARATOR'));

    // Verify RcMenuItem renders distinct RcIcon SVG paths (not fallback info circle)
    const menuIcons = menuPanel.findAll((el) => el.tagName === 'RC-ICON');
    assert.equal(menuIcons.length, 3);
    assert.deepEqual(
      menuIcons.map((el) => el.getAttribute('data-icon')),
      ['file-text', 'layers', 'moon'],
    );
    const menuSvgPaths = menuIcons.map((el) =>
      el
        .findAll((n) => n.localName === 'path' || n.localName === 'polygon' || n.localName === 'polyline' || n.localName === 'rect')
        .map((n) => n.getAttribute('d') || n.getAttribute('points') || n.localName)
        .join('|'),
    );
    assert.equal(new Set(menuSvgPaths).size, 3, 'menu items must render distinct SVG shapes for file-text, layers, moon');

    // Verify RcTabs renders RcIcon for tab.icon
    const tabIconSsr = renderToString(
      h(RcTabs, {
        tabs: [
          { id: 't1', label: 'Files', icon: 'file-text', content: 'A' },
          { id: 't2', label: 'Layers', icon: 'layers', content: 'B' },
        ],
      }),
    );
    assert.ok(tabIconSsr.includes('data-icon="file-text"'));
    assert.ok(tabIconSsr.includes('data-icon="layers"'));
    assert.ok(tabIconSsr.includes('rc-tabs-tab-icon'));

    const itemBtns = menuPanel.findAll((el) => el.className.includes('rc-menu-item-btn'));
    assert.equal(itemBtns.length, 3);
    // Disabled item does nothing
    itemBtns[2].dispatchEvent({ type: 'click' });
    await flush();
    assert.deepEqual(menuActions, []);
    // Danger item fires & closes menu
    itemBtns[1].dispatchEvent({ type: 'click' });
    await flush();
    assert.deepEqual(menuActions, ['delete']);
    assert.equal(root.findOne((el) => el.className.includes('rc-menu-panel')), null);
  } finally {
    render(null, root);
    globalThis.document = prevDoc;
  }
});

// ---------------------------------------------------------------------------
// 15. Regression Tests for UI Accessibility, Keyboard, Lifecycle & Edge Cases
// ---------------------------------------------------------------------------

test('RcSelect searchable keyboard nav, ARIA linkage, disabled close, and multiple-mode a11y', async () => {
  const { doc, root } = createMockDOM();
  const prevDoc = globalThis.document;
  globalThis.document = doc;
  try {
    const val = signal('');
    const isDisabled = signal(false);
    const App = () =>
      h(
        RcField,
        { label: 'Status', forId: 'status-sel' },
        h(RcSelect, {
          id: 'status-sel',
          searchable: true,
          disabled: isDisabled.value,
          value: val.value,
          options: [
            { value: 'disabled-first', label: 'Alpha Disabled', disabled: true },
            { value: 'open', label: 'Alpha Open' },
            { value: 'closed', label: 'Alpha Closed' },
          ],
          onChange: (v) => {
            val.value = v;
          },
        }),
      );

    render(h(App, null), root);
    const selectEl = root.findOne((el) => el.tagName === 'RC-SELECT');
    const labelEl = root.findOne((el) => el.tagName === 'LABEL');
    assert.equal(selectEl.getAttribute('aria-labelledby'), labelEl.getAttribute('id'));

    // Open via click: activeIndex must skip disabled first option -> index 1 ("Alpha Open")
    selectEl.dispatchEvent({ type: 'click' });
    await flush();
    const searchInput = root.findOne((el) => el.className.includes('rc-select-search-input'));
    const listbox = root.findOne((el) => el.getAttribute('role') === 'listbox');
    const opts = root.findAll((el) => el.getAttribute('role') === 'option');
    assert.equal(doc.activeElement, searchInput, 'search input receives focus on open');
    assert.equal(selectEl.getAttribute('aria-controls'), listbox.getAttribute('id'));
    assert.equal(
      selectEl.getAttribute('aria-activedescendant'),
      null,
      '<rc-select> omits aria-activedescendant while focus is in search input',
    );
    assert.equal(searchInput.getAttribute('role'), 'combobox');
    assert.equal(searchInput.getAttribute('aria-expanded'), 'true');
    assert.equal(searchInput.getAttribute('aria-activedescendant'), opts[1].getAttribute('id'));
    for (const opt of opts) {
      assert.equal(opt.getAttribute('tabindex'), null, 'options must not carry tabindex="0"');
    }

    // Space inside search input must NOT preventDefault or close dropdown
    const spaceAllowed = searchInput.dispatchEvent({ type: 'keydown', key: ' ' });
    assert.equal(spaceAllowed, true);
    assert.ok(root.findOne((el) => el.className.includes('rc-select-panel')));

    // ArrowDown while focused in search input moves active option to index 2 ("Alpha Closed")
    searchInput.dispatchEvent({ type: 'keydown', key: 'ArrowDown' });
    await flush();
    const optsAfterDown = root.findAll((el) => el.getAttribute('role') === 'option');
    assert.equal(searchInput.getAttribute('aria-activedescendant'), optsAfterDown[2].getAttribute('id'));

    // Enter while focused in search input selects index 2, closes panel, and focuses <rc-select>
    searchInput.dispatchEvent({ type: 'keydown', key: 'Enter' });
    await flush();
    assert.equal(val.value, 'closed');
    assert.equal(root.findOne((el) => el.className.includes('rc-select-panel')), null);
    assert.equal(doc.activeElement, selectEl, 'focus returns to <rc-select> after Enter selection');

    // Reopen, search filter where first visible match is disabled -> skips to first enabled visible match
    selectEl.dispatchEvent({ type: 'click' });
    await flush();
    const searchInput2 = root.findOne((el) => el.className.includes('rc-select-search-input'));
    searchInput2.value = 'Alpha';
    searchInput2.dispatchEvent({ type: 'input', target: searchInput2 });
    await flush();
    const filteredOpts = root.findAll((el) => el.getAttribute('role') === 'option');
    assert.equal(searchInput2.getAttribute('aria-activedescendant'), filteredOpts[1].getAttribute('id'));

    // Escape while focused in search input closes panel and returns focus to <rc-select>
    searchInput2.dispatchEvent({ type: 'keydown', key: 'Escape' });
    await flush();
    assert.equal(root.findOne((el) => el.className.includes('rc-select-panel')), null);
    assert.equal(doc.activeElement, selectEl, 'focus returns to <rc-select> on Escape');

    // Panel closes if `disabled` becomes true while open
    selectEl.dispatchEvent({ type: 'click' });
    await flush();
    assert.ok(root.findOne((el) => el.className.includes('rc-select-panel')));
    isDisabled.value = true;
    await flush();
    assert.equal(root.findOne((el) => el.className.includes('rc-select-panel')), null);

    // Multiple mode must NOT render any focusable <input> inside aria-hidden="true"
    render(
      h(RcSelect, {
        multiple: true,
        value: ['a'],
        options: [
          { value: 'a', label: 'A' },
          { value: 'b', label: 'B' },
        ],
      }),
      root,
    );
    root.findOne((el) => el.tagName === 'RC-SELECT').dispatchEvent({ type: 'click' });
    await flush();
    const hiddenEls = root.findAll((el) => el.getAttribute('aria-hidden') === 'true');
    for (const hiddenEl of hiddenEls) {
      assert.equal(
        hiddenEl.findOne((el) => el.tagName === 'INPUT'),
        null,
        'no focusable <input> may appear inside aria-hidden="true"',
      );
    }
  } finally {
    render(null, root);
    globalThis.document = prevDoc;
  }
});

test('RcTabs moves DOM focus across 3+ tabs and scopes IDs per instance', async () => {
  const { doc, root } = createMockDOM();
  const prevDoc = globalThis.document;
  globalThis.document = doc;
  try {
    render(
      h(
        'div',
        null,
        h(RcTabs, {
          tabs: [
            { id: 'one', label: 'One', content: 'Body 1' },
            { id: 'two', label: 'Two', content: 'Body 2' },
            { id: 'three', label: 'Three', content: 'Body 3' },
          ],
        }),
        h(RcTabs, {
          tabs: [
            { id: 'one', label: 'Second One', content: 'Other 1' },
          ],
        }),
      ),
      root,
    );

    const allTabs = root.findAll((el) => el.getAttribute('role') === 'tab');
    const allIds = allTabs.map((t) => t.getAttribute('id'));
    assert.equal(new Set(allIds).size, allIds.length, 'tab IDs across multiple RcTabs must be globally unique');

    // Step across Tab 0 -> Tab 1 -> Tab 2 via ArrowRight on doc.activeElement
    allTabs[0].focus();
    doc.activeElement.dispatchEvent({ type: 'keydown', key: 'ArrowRight' });
    await flush();
    assert.equal(doc.activeElement, allTabs[1]);
    assert.ok(root.textContent.includes('Body 2'));

    doc.activeElement.dispatchEvent({ type: 'keydown', key: 'ArrowRight' });
    await flush();
    assert.equal(doc.activeElement, allTabs[2]);
    assert.ok(root.textContent.includes('Body 3'));

    doc.activeElement.dispatchEvent({ type: 'keydown', key: 'Home' });
    await flush();
    assert.equal(doc.activeElement, allTabs[0]);

    doc.activeElement.dispatchEvent({ type: 'keydown', key: 'End' });
    await flush();
    assert.equal(doc.activeElement, allTabs[2]);

    // Modifier combos (Ctrl+Home scroll-to-top, Alt/Meta+ArrowLeft browser back) must NOT hijack tab state
    for (const combo of [
      { key: 'Home', ctrlKey: true },
      { key: 'ArrowLeft', altKey: true },
      { key: 'ArrowRight', metaKey: true },
    ]) {
      let prevented = false;
      doc.activeElement.dispatchEvent({
        type: 'keydown',
        ...combo,
        preventDefault() {
          prevented = true;
        },
      });
      await flush();
      assert.equal(prevented, false, `RcTabs must not preventDefault on ${JSON.stringify(combo)}`);
      assert.equal(doc.activeElement, allTabs[2]);
      assert.ok(root.textContent.includes('Body 3'));
    }
  } finally {
    render(null, root);
    globalThis.document = prevDoc;
  }
});

test('RcSlider uncontrolled initial value updates, caps showTicks on tiny step, and forwards input attrs', async () => {
  const { doc, root } = createMockDOM();
  const prevDoc = globalThis.document;
  globalThis.document = doc;
  try {
    render(
      h(RcSlider, {
        id: 'vol-range',
        name: 'volume',
        'aria-label': 'Volume control',
        value: 50,
        min: 0,
        max: 100,
        step: 1e-12,
        showValue: true,
        showTicks: true,
      }),
      root,
    );

    const wrapper = root.findOne((el) => el.className.includes('rc-slider'));
    const input = root.findOne((el) => el.tagName === 'INPUT');
    assert.equal(wrapper.getAttribute('id'), null);
    assert.equal(wrapper.getAttribute('name'), null);
    assert.equal(input.getAttribute('id'), 'vol-range');
    assert.equal(input.getAttribute('name'), 'volume');
    assert.equal(input.getAttribute('aria-label'), 'Volume control');
    assert.equal(input.value, '50');

    // Ticks must be capped rather than infinite-looping on step=1e-12
    const ticks = root.findAll((el) => el.className.includes('rc-slider-tick') && !el.className.includes('rc-slider-ticks'));
    assert.ok(ticks.length > 0 && ticks.length <= 101);

    // Uncontrolled slider with initial `value={50}` must update when dragged
    input.value = '75';
    input.dispatchEvent({ type: 'input', target: input });
    await flush();
    assert.equal(input.value, '75');
    assert.ok(wrapper.textContent.includes('75'));
  } finally {
    render(null, root);
    globalThis.document = prevDoc;
  }
});

test('RcDialogHost upgrades SSR-hydrated <dialog open> via close()+showModal(), syncs external close, and avoids duplicate ARIA', async () => {
  const { doc, root } = createMockDOM();
  const prevDoc = globalThis.document;
  try {
    const svc = createDialogService();
    const confirmPromise = svc.confirm({ title: 'Hydrated Modal', message: 'Check modal upgrade' });

    // 1. Render SSR HTML while `document` is undefined -> emits `<dialog open ...>`
    globalThis.document = undefined;
    const ssrHtml = renderToString(h(RcDialogHost, { service: svc }));
    assert.ok(ssrHtml.includes('<dialog open'));
    assert.ok(!ssrHtml.includes('role="dialog"'), 'inner <rc-dialog-container> must not duplicate role="dialog"');

    // 2. Hydrate SSR HTML in browser DOM where <dialog> already has `open` attribute
    globalThis.document = doc;
    parseSsrHtmlInto(root, ssrHtml);
    const hydratedDialog = root.findOne((el) => el.tagName === 'DIALOG');
    assert.equal(hydratedDialog.open, true);
    assert.equal(hydratedDialog.matches(':modal'), false);

    hydrate(h(RcDialogHost, { service: svc }), root);
    await flush();

    // Dialog must still be mounted, upgraded to modal via close() -> showModal()
    assert.equal(svc.dialogs.value.length, 1);
    assert.equal(hydratedDialog.matches(':modal'), true, 'SSR-hydrated <dialog open> must be promoted to modal');
    assert.ok(hydratedDialog.closeCount >= 1 && hydratedDialog.showModalCount >= 1);

    // 3. External native close() must sync with dialog service and resolve confirm() -> false
    hydratedDialog.close();
    await flush();
    assert.equal(svc.dialogs.value.length, 0);
    assert.equal(await confirmPromise, false);
  } finally {
    globalThis.document = doc;
    render(null, root);
    globalThis.document = prevDoc;
  }
});

test('RcAccordion handles VNode titles without collision, omitted id/title with expanded, and inert/ARIA linkage', async () => {
  const { doc, root } = createMockDOM();
  const prevDoc = globalThis.document;
  globalThis.document = doc;
  try {
    render(
      h(
        RcAccordion,
        null,
        h(RcAccordionItem, { title: h('span', null, 'First VNode'), expanded: true }, 'Body A'),
        h(RcAccordionItem, { title: h('span', null, 'Second VNode') }, 'Body B'),
        h(RcAccordionItem, { expanded: false }, 'Untitled Body'),
      ),
      root,
    );

    const items = root.findAll((el) => el.tagName === 'RC-ACCORDION-ITEM');
    assert.equal(items.length, 3);
    assert.ok(items[0].className.includes('rc-accordion-item-expanded'));
    assert.ok(!items[1].className.includes('rc-accordion-item-expanded'));

    // Check ARIA controls/labelledby and inert on collapsed bodies
    const hdr0 = items[0].findOne((el) => el.className === 'rc-accordion-header');
    const body0 = items[0].findOne((el) => el.className === 'rc-accordion-body');
    const hdr1 = items[1].findOne((el) => el.className === 'rc-accordion-header');
    const body1 = items[1].findOne((el) => el.className === 'rc-accordion-body');
    assert.equal(hdr0.getAttribute('aria-controls'), body0.getAttribute('id'));
    assert.equal(body0.getAttribute('aria-labelledby'), hdr0.getAttribute('id'));
    assert.equal(body0.hasAttribute('inert'), false);
    assert.equal(body1.hasAttribute('inert'), true);

    // Toggling second VNode-titled item must NOT collide with first item
    hdr1.dispatchEvent({ type: 'click' });
    await flush();
    assert.ok(!items[0].className.includes('rc-accordion-item-expanded'));
    assert.ok(items[1].className.includes('rc-accordion-item-expanded'));
    assert.equal(body0.hasAttribute('inert'), true);
    assert.equal(body1.hasAttribute('inert'), false);

    // Fresh mount: omitted id & title with expanded: true starts expanded
    render(null, root);
    render(
      h(RcAccordion, null, h(RcAccordionItem, { expanded: true }, 'Omitted Title Expanded')),
      root,
    );
    const untitled = root.findOne((el) => el.tagName === 'RC-ACCORDION-ITEM');
    assert.ok(untitled.className.includes('rc-accordion-item-expanded'));
  } finally {
    render(null, root);
    globalThis.document = prevDoc;
  }
});

test('RcRadioGroup implements roving tabindex and Arrow key navigation skipping disabled options', async () => {
  const { doc, root } = createMockDOM();
  const prevDoc = globalThis.document;
  globalThis.document = doc;
  try {
    const val = signal('a');
    const App = () =>
      h(RcRadioGroup, {
        name: 'tier',
        value: val.value,
        options: [
          { value: 'a', label: 'A' },
          { value: 'b', label: 'B', disabled: true },
          { value: 'c', label: 'C' },
        ],
        onChange: (next) => {
          val.value = next;
        },
      });

    render(h(App, null), root);
    const radios = root.findAll((el) => el.tagName === 'RC-RADIO-BUTTON');
    assert.equal(radios[0].getAttribute('tabindex'), '0');
    assert.equal(radios[1].getAttribute('tabindex'), null);
    assert.equal(radios[2].getAttribute('tabindex'), '-1');

    radios[0].focus();
    radios[0].dispatchEvent({ type: 'keydown', key: 'ArrowDown' });
    await flush();
    assert.equal(val.value, 'c');
    assert.equal(doc.activeElement, radios[2]);
    assert.equal(radios[0].getAttribute('tabindex'), '-1');
    assert.equal(radios[2].getAttribute('tabindex'), '0');

    // Wrap backward to 'a'
    radios[2].dispatchEvent({ type: 'keydown', key: 'ArrowLeft' });
    await flush();
    assert.equal(val.value, 'a');
    assert.equal(doc.activeElement, radios[0]);
  } finally {
    render(null, root);
    globalThis.document = prevDoc;
  }
});

test('RcCheckbox forwards input attributes to <input> instead of <label>', () => {
  const ssr = renderToString(
    h(RcCheckbox, {
      checked: false,
      label: 'Accept',
      required: true,
      value: 'yes',
      tabindex: 0,
      'aria-describedby': 'terms-hint',
    }),
  );
  assert.ok(!ssr.includes('<label required'));
  assert.ok(!ssr.includes('<label aria-describedby'));
  assert.match(ssr, /<input[^>]*aria-describedby="terms-hint"/);
  assert.match(ssr, /<input[^>]*value="yes"/);
  assert.match(ssr, /<input[^>]*required/);
});

test('RcMenu supports keyboard arrow nav, focus restore, trigger ARIA, disabled trigger guard, and string minWidth', async () => {
  const { doc, root } = createMockDOM();
  const prevDoc = globalThis.document;
  globalThis.document = doc;
  try {
    const clicked = [];
    render(
      h(
        'div',
        null,
        h(RcMenu, {
          minWidth: '14rem',
          trigger: h('button', { type: 'button', id: 'menu-btn' }, 'Open'),
          items: [
            { label: 'First', onClick: () => clicked.push('first') },
            { label: 'Disabled', disabled: true, onClick: () => clicked.push('disabled') },
            { label: 'Last', onClick: () => clicked.push('last') },
          ],
        }),
        h(RcMenu, {
          trigger: h('button', { type: 'button', id: 'disabled-menu-btn', disabled: true }, 'Locked'),
          items: [{ label: 'Hidden' }],
        }),
      ),
      root,
    );

    const triggerBtn = doc.getElementById('menu-btn');
    assert.equal(triggerBtn.getAttribute('aria-haspopup'), 'menu');
    assert.equal(triggerBtn.getAttribute('aria-expanded'), 'false');

    // Disabled trigger must NOT open menu (clicking button or wrapper span)
    const disabledBtn = doc.getElementById('disabled-menu-btn');
    disabledBtn.dispatchEvent({ type: 'click' });
    disabledBtn.parentNode.dispatchEvent({ type: 'click' });
    await flush();
    assert.equal(root.findOne((el) => el.className.includes('rc-menu-panel')), null);

    // Open enabled menu via ArrowDown -> focuses first enabled menuitem
    triggerBtn.focus();
    triggerBtn.dispatchEvent({ type: 'keydown', key: 'ArrowDown' });
    await flush();
    const panel = root.findOne((el) => el.className.includes('rc-menu-panel'));
    assert.ok(panel);
    assert.equal(panel.style.getPropertyValue('min-width'), '14rem', 'string minWidth must not append px');
    assert.equal(triggerBtn.getAttribute('aria-expanded'), 'true');
    assert.equal(triggerBtn.getAttribute('aria-controls'), panel.getAttribute('id'));

    const items = panel.findAll((el) => el.getAttribute('role') === 'menuitem');
    assert.equal(doc.activeElement, items[0]);

    // ArrowDown skips disabled item [1] and focuses item [2]
    items[0].dispatchEvent({ type: 'keydown', key: 'ArrowDown' });
    assert.equal(doc.activeElement, items[2]);

    // Escape closes menu and restores focus to trigger button
    items[2].dispatchEvent({ type: 'keydown', key: 'Escape' });
    await flush();
    assert.equal(root.findOne((el) => el.className.includes('rc-menu-panel')), null);
    assert.equal(doc.activeElement, triggerBtn);
  } finally {
    render(null, root);
    globalThis.document = prevDoc;
  }
});

test('RcCheckbox supports uncontrolled toggling, controlled decline restoration, and FieldContext wiring', async () => {
  const { doc, root } = createMockDOM();
  const prevDoc = globalThis.document;
  globalThis.document = doc;
  try {
    // 1. Uncontrolled checkbox toggles internally
    render(h(RcCheckbox, { defaultChecked: false, label: 'Remember me' }), root);
    const cbInput = root.findOne((el) => el.className.includes('rc-checkbox-input'));
    assert.equal(cbInput.checked, false);
    cbInput.checked = true;
    cbInput.dispatchEvent({ type: 'change', target: cbInput });
    await flush();
    assert.ok(root.findOne((el) => el.className.includes('rc-checkbox-checked')));
    assert.equal(cbInput.checked, true);
    render(null, root);

    // 2. Controlled checkbox where parent declines restores input.checked
    const attempts = [];
    render(
      h(RcCheckbox, {
        checked: false,
        label: 'Locked off',
        onChange: (next) => attempts.push(next),
      }),
      root,
    );
    const ctrlInput = root.findOne((el) => el.className.includes('rc-checkbox-input'));
    ctrlInput.checked = true;
    ctrlInput.dispatchEvent({ type: 'change', target: ctrlInput });
    await flush();
    assert.deepEqual(attempts, [true]);
    assert.equal(ctrlInput.checked, false, 'controlled checkbox must restore DOM checked when parent declines');
    assert.equal(root.findOne((el) => el.className.includes('rc-checkbox-checked')), null);
    render(null, root);

    // 3. FieldContext wiring onto RcCheckbox & RcToggle
    const ssr = renderToString(
      h(
        'div',
        null,
        h(
          RcField,
          { label: 'Consent', forId: 'consent-cb', required: true, error: 'Consent is required' },
          h(RcCheckbox, { label: 'I agree' }),
        ),
        h(
          RcField,
          { label: 'Dark mode', forId: 'dark-toggle' },
          h(RcToggle, { checked: false }),
        ),
      ),
    );
    assert.match(ssr, /class="rc-checkbox[^"]*rc-checkbox-danger/);
    assert.match(ssr, /<input[^>]*id="consent-cb"[^>]*required[^>]*aria-describedby="consent-cb-error"[^>]*aria-invalid="true"/);
    assert.match(ssr, /<rc-toggle[^>]*id="dark-toggle"/);
  } finally {
    render(null, root);
    globalThis.document = prevDoc;
  }
});

test('RcAccordionItem supports Signal expanded and skips accordion.toggle when externally controlled', async () => {
  const { doc, root } = createMockDOM();
  const prevDoc = globalThis.document;
  globalThis.document = doc;
  try {
    const extOpen = signal(false);
    const changes = [];
    render(
      h(
        RcAccordion,
        null,
        h(RcAccordionItem, { id: 'uncontrolled', title: 'Uncontrolled', expanded: true }, 'Body U'),
        h(
          RcAccordionItem,
          {
            id: 'controlled',
            title: 'Controlled',
            expanded: extOpen,
            onExpandedChange: (next) => changes.push(next),
          },
          'Body C',
        ),
      ),
      root,
    );

    const items = root.findAll((el) => el.tagName === 'RC-ACCORDION-ITEM');
    assert.ok(items[0].className.includes('rc-accordion-item-expanded'));
    assert.ok(!items[1].className.includes('rc-accordion-item-expanded'));

    // Signal update expands controlled item reactively without collapsing uncontrolled sibling
    extOpen.value = true;
    await flush();
    assert.ok(items[0].className.includes('rc-accordion-item-expanded'));
    assert.ok(items[1].className.includes('rc-accordion-item-expanded'));

    // Clicking controlled header calls onExpandedChange(false) and does NOT toggle accordion openIds
    const ctrlHeader = items[1].findOne((el) => el.className === 'rc-accordion-header');
    ctrlHeader.dispatchEvent({ type: 'click' });
    await flush();
    assert.deepEqual(changes, [false]);
    assert.ok(items[0].className.includes('rc-accordion-item-expanded'), 'uncontrolled sibling stays open');
    assert.ok(items[1].className.includes('rc-accordion-item-expanded'), 'controlled item awaits external update');
  } finally {
    render(null, root);
    globalThis.document = prevDoc;
  }
});

test('RcSelect unwraps Signal loading, renders loading row, and maps required -> aria-required without leaking name/required', async () => {
  const { doc, root } = createMockDOM();
  const prevDoc = globalThis.document;
  globalThis.document = doc;
  try {
    const loadingSig = signal(true);
    render(
      h(RcSelect, {
        id: 'async-sel',
        name: 'country',
        required: true,
        loading: loadingSig,
        options: [],
      }),
      root,
    );

    const selectEl = root.findOne((el) => el.tagName === 'RC-SELECT');
    assert.equal(selectEl.getAttribute('aria-required'), 'true');
    assert.equal(selectEl.getAttribute('name'), null, 'name must not leak onto <rc-select>');
    assert.equal(selectEl.getAttribute('required'), null, 'required must not leak onto <rc-select>');

    selectEl.dispatchEvent({ type: 'click' });
    await flush();
    const loadingRow = root.findOne((el) => el.className.includes('rc-select-loading'));
    assert.ok(loadingRow, 'non-searchable loading select must render loading indicator row inside .rc-select-options');
    assert.equal(loadingRow.getAttribute('role'), 'status');

    loadingSig.value = false;
    await flush();
    assert.equal(root.findOne((el) => el.className.includes('rc-select-loading')), null);
    assert.ok(root.findOne((el) => el.className.includes('rc-select-no-options')));
  } finally {
    render(null, root);
    globalThis.document = prevDoc;
  }
});

test('RcTabs falls back to first enabled tab and sets aria-controls only on active tab', () => {
  const ssr = renderToString(
    h(RcTabs, {
      id: 'fallback-tabs',
      activeId: 'missing-id',
      tabs: [
        { id: 'disabled-first', label: 'Disabled', disabled: true, content: 'Locked' },
        { id: 'enabled-second', label: 'Enabled', content: 'Visible Body' },
        { id: 'enabled-third', label: 'Third', content: 'Third Body' },
      ],
    }),
  );
  assert.match(ssr, /id="fallback-tabs-tab-enabled-second"[^>]*aria-selected="true"[^>]*aria-controls="fallback-tabs-tabpanel-enabled-second"/);
  assert.doesNotMatch(ssr, /id="fallback-tabs-tab-disabled-first"[^>]*aria-controls=/);
  assert.doesNotMatch(ssr, /id="fallback-tabs-tab-enabled-third"[^>]*aria-controls=/);
  assert.ok(ssr.includes('Visible Body'));
});

test('RcDialogHost tracks mousedown for backdrop click, falls back to aria-label="Dialog", and closeAll closes all even on throwing onClose', async () => {
  const { doc, root } = createMockDOM();
  const prevDoc = globalThis.document;
  globalThis.document = doc;
  try {
    const svc = createDialogService();
    svc.open({ content: 'Untitled modal' });
    render(h(RcDialogHost, { service: svc }), root);
    await flush();

    const dlg = root.findOne((el) => el.tagName === 'DIALOG');
    assert.equal(dlg.getAttribute('aria-labelledby'), null);
    assert.equal(dlg.getAttribute('aria-label'), 'Dialog');

    // Drag from inside dialog container to backdrop must NOT close dialog
    const container = dlg.findOne((el) => el.tagName === 'RC-DIALOG-CONTAINER');
    container.dispatchEvent({ type: 'mousedown', target: container });
    dlg.dispatchEvent({ type: 'click', target: dlg, currentTarget: dlg });
    await flush();
    assert.equal(svc.dialogs.value.length, 1, 'dragging from inside dialog to backdrop must not close dialog');

    // Direct mousedown + click on backdrop closes dialog
    dlg.dispatchEvent({ type: 'mousedown', target: dlg, currentTarget: dlg });
    dlg.dispatchEvent({ type: 'click', target: dlg, currentTarget: dlg });
    await flush();
    assert.equal(svc.dialogs.value.length, 0);

    // closeAll() closes every dialog even if an earlier onClose throws, then re-throws first error
    const closed = [];
    const firstErr = new Error('first onClose failure');
    svc.open({
      title: 'D1',
      onClose: () => {
        closed.push('D1');
        throw firstErr;
      },
    });
    svc.open({
      title: 'D2',
      onClose: () => {
        closed.push('D2');
        throw new Error('second failure');
      },
    });
    svc.open({
      title: 'D3',
      onClose: () => {
        closed.push('D3');
      },
    });
    assert.throws(() => svc.closeAll(), (err) => err === firstErr);
    assert.deepEqual(closed, ['D1', 'D2', 'D3']);
    assert.equal(svc.dialogs.value.length, 0);
  } finally {
    render(null, root);
    globalThis.document = prevDoc;
  }
});

test('RcTable ignores Object.prototype properties and RcMenu focuses items on ArrowDown/ArrowUp when already open', async () => {
  const ssr = renderToString(
    h(RcTable, {
      columns: [
        { key: 'name', label: 'Name' },
        { key: 'constructor', label: 'Ctor' },
        { key: 'toString', label: 'ToStr' },
      ],
      rows: [{ id: 1, name: 'Row 1' }],
    }),
  );
  assert.ok(ssr.includes('Row 1'));
  assert.ok(!ssr.includes('function Object'), 'must not read Object.prototype.constructor');
  assert.ok(!ssr.includes('function toString'), 'must not read Object.prototype.toString');

  const { doc, root } = createMockDOM();
  const prevDoc = globalThis.document;
  globalThis.document = doc;
  try {
    render(
      h(RcMenu, {
        trigger: h('button', { type: 'button', id: 'reopen-menu-btn' }, 'Menu'),
        items: [
          { label: 'Alpha' },
          { label: 'Omega' },
        ],
      }),
      root,
    );
    const triggerBtn = doc.getElementById('reopen-menu-btn');
    triggerBtn.dispatchEvent({ type: 'click' });
    await flush();
    const items = root.findAll((el) => el.getAttribute('role') === 'menuitem');
    assert.equal(items.length, 2);

    // Move focus back to trigger while menu stays open, then press ArrowUp -> focuses last item; ArrowDown -> first item
    triggerBtn.focus();
    assert.equal(doc.activeElement, triggerBtn);
    triggerBtn.dispatchEvent({ type: 'keydown', key: 'ArrowUp' });
    assert.equal(doc.activeElement, items[1], 'ArrowUp on open menu trigger must focus last enabled item');

    triggerBtn.focus();
    triggerBtn.dispatchEvent({ type: 'keydown', key: 'ArrowDown' });
    assert.equal(doc.activeElement, items[0], 'ArrowDown on open menu trigger must focus first enabled item');
  } finally {
    render(null, root);
    globalThis.document = prevDoc;
  }
});

test('RcRadioGroup preserves Tab stop for wrapped <RcRadioButton> children, skips nested groups, and handles opaque wrappers (M-44)', () => {
  // 1. Radios wrapped in nested <div>s with no checked value -> first enabled gets tabindex="0", skips nested RcRadioGroup
  const wrappedSsr = renderToString(
    h(
      RcRadioGroup,
      { name: 'outer', value: '' },
      h('div', { class: 'row' }, h(RcRadioButton, { value: 'disabled-a', disabled: true }, 'Disabled A')),
      h(
        'div',
        { class: 'row' },
        h(
          RcRadioGroup,
          { name: 'inner', value: 'inner-1' },
          h(RcRadioButton, { value: 'inner-1' }, 'Inner 1'),
        ),
      ),
      h('div', { class: 'row' }, h(RcRadioButton, { value: 'first-enabled' }, 'First Enabled')),
      h('div', { class: 'row' }, h(RcRadioButton, { value: 'second-enabled' }, 'Second Enabled')),
    ),
  );
  // First enabled in outer group must have tabindex="0"; second must have tabindex="-1"
  assert.match(wrappedSsr, /tabindex="0"[^>]*>(?:(?!<\/rc-radio-button>).)*First Enabled/);
  assert.match(wrappedSsr, /tabindex="-1"[^>]*>(?:(?!<\/rc-radio-button>).)*Second Enabled/);

  // 2. Opaque custom component wrapper (static VNode traversal finds 0 RcRadioButtons) -> enabled radios default to tabindex="0"
  function OpaqueRadios() {
    return h(
      'div',
      null,
      h(RcRadioButton, { value: 'x' }, 'Option X'),
      h(RcRadioButton, { value: 'y', disabled: true }, 'Option Y'),
    );
  }
  const opaqueSsr = renderToString(h(RcRadioGroup, { name: 'opaque', value: '' }, h(OpaqueRadios, null)));
  assert.match(opaqueSsr, /tabindex="0"[^>]*>(?:(?!<\/rc-radio-button>).)*Option X/);
  assert.doesNotMatch(opaqueSsr, /tabindex="0"[^>]*>(?:(?!<\/rc-radio-button>).)*Option Y/);
});

test('RcSelect emits hidden input(s) for name prop and restores focus to trigger on Tab from searchable input', async () => {
  // Hidden input in single and multiple modes
  const singleSsr = renderToString(
    h(RcSelect, {
      name: 'country',
      value: 'de',
      options: [
        { value: 'en', label: 'UK' },
        { value: 'de', label: 'Germany' },
      ],
    }),
  );
  assert.match(singleSsr, /<input[^>]*type="hidden"[^>]*name="country"[^>]*value="de"/);

  const multiSsr = renderToString(
    h(RcSelect, {
      name: 'tags',
      multiple: true,
      value: ['alpha', 'beta'],
      options: [
        { value: 'alpha', label: 'Alpha' },
        { value: 'beta', label: 'Beta' },
      ],
    }),
  );
  assert.match(multiSsr, /<input[^>]*type="hidden"[^>]*name="tags"[^>]*value="alpha"/);
  assert.match(multiSsr, /<input[^>]*type="hidden"[^>]*name="tags"[^>]*value="beta"/);

  // Tab from searchable input restores focus to trigger before closing panel without preventDefault
  const { doc, root } = createMockDOM();
  const prevDoc = globalThis.document;
  globalThis.document = doc;
  try {
    render(
      h(RcSelect, {
        searchable: true,
        value: 'en',
        options: [
          { value: 'en', label: 'English' },
          { value: 'de', label: 'Deutsch' },
        ],
      }),
      root,
    );

    const trigger = root.findOne((el) => el.tagName === 'RC-SELECT');
    trigger.dispatchEvent({ type: 'click' });
    await flush();
    const searchInput = root.findOne((el) => el.className.includes('rc-select-search-input'));
    assert.ok(searchInput);
    searchInput.focus();
    assert.equal(doc.activeElement, searchInput);

    const tabNotPrevented = searchInput.dispatchEvent({ type: 'keydown', key: 'Tab' });
    await flush();
    assert.equal(tabNotPrevented, true, 'Tab must not preventDefault so native focus traversal continues');
    assert.equal(root.findOne((el) => el.className.includes('rc-select-panel')), null, 'Panel must close on Tab');
    assert.equal(
      doc.activeElement,
      trigger,
      'Focus must restore to trigger before closing searchable panel instead of dropping to body/null',
    );
  } finally {
    render(null, root);
    globalThis.document = prevDoc;
  }
});

test('RcTable skips onRowClick for combobox/option/radio/menuitem/textbox interactive roles', () => {
  const { doc, root } = createMockDOM();
  const prevDoc = globalThis.document;
  globalThis.document = doc;
  try {
    const clickedRows = [];
    const roles = ['combobox', 'option', 'radio', 'menuitem', 'textbox'];
    render(
      h(RcTable, {
        columns: [
          {
            key: 'controls',
            label: 'Controls',
            render: () =>
              h(
                'div',
                null,
                ...roles.map((r) => h('span', { role: r, 'data-role-probe': r }, h('em', null, r))),
                h('span', { class: 'plain-text' }, 'Plain'),
              ),
          },
        ],
        rows: [{ id: 1 }],
        onRowClick: (row) => clickedRows.push(row.id),
      }),
      root,
    );

    for (const r of roles) {
      const probe = root.findOne((el) => el.getAttribute('data-role-probe') === r);
      const inner = probe.findOne((el) => el.tagName === 'EM');
      inner.dispatchEvent({ type: 'click' });
    }
    assert.equal(clickedRows.length, 0, 'Interactive ARIA roles inside cell must not trigger onRowClick');

    root.findOne((el) => el.className === 'plain-text').dispatchEvent({ type: 'click' });
    assert.deepEqual(clickedRows, [1]);
  } finally {
    render(null, root);
    globalThis.document = prevDoc;
  }
});

test('RcTabs ignores disabled activeId and assigns tabindex="0" to first enabled tab', () => {
  const ssr = renderToString(
    h(RcTabs, {
      id: 'disabled-active-tabs',
      activeId: 'tab-disabled',
      tabs: [
        { id: 'tab-disabled', label: 'Locked', disabled: true, content: 'Locked Body' },
        { id: 'tab-open', label: 'Open', content: 'Open Body' },
      ],
    }),
  );
  assert.match(ssr, /id="disabled-active-tabs-tab-tab-open"[^>]*aria-selected="true"[^>]*tabindex="0"/);
  assert.match(ssr, /id="disabled-active-tabs-tab-tab-disabled"[^>]*aria-selected="false"[^>]*tabindex="-1"/);
  assert.ok(ssr.includes('Open Body'));

  // When all tabs are disabled, none receives tabindex="0"
  const allDisabledSsr = renderToString(
    h(RcTabs, {
      id: 'all-disabled-tabs',
      activeId: 'd1',
      tabs: [
        { id: 'd1', label: 'D1', disabled: true, content: 'One' },
        { id: 'd2', label: 'D2', disabled: true, content: 'Two' },
      ],
    }),
  );
  assert.doesNotMatch(allDisabledSsr, /tabindex="0"/);
});

test('RcAccordion filters non-object entries in items without throwing', () => {
  const ssr = renderToString(
    h(RcAccordion, {
      items: /** @type {any} */ ([
        null,
        undefined,
        'invalid-string',
        123,
        { title: 'Valid Section', content: 'Safe Content', expanded: true },
      ]),
    }),
  );
  assert.ok(ssr.includes('Valid Section'));
  assert.ok(ssr.includes('Safe Content'));
  assert.ok(ssr.includes('rc-accordion-item-expanded'));
});

test('RcMenu clamps overlay using numeric minWidth and propagates disabled/aria-disabled to cloned trigger', async () => {
  // Disabled propagation on cloned VNode trigger
  const disabledSsr = renderToString(
    h(RcMenu, {
      disabled: true,
      trigger: h('button', { type: 'button', class: 'menu-trig' }, 'Actions'),
      items: [{ label: 'Edit' }],
    }),
  );
  assert.match(disabledSsr, /<button[^>]*\bdisabled\b[^>]*aria-disabled="true"/);

  // Numeric minWidth passed to computeFixedOverlayStyle clamps left edge inside viewport
  const { doc, root } = createMockDOM();
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  globalThis.document = doc;
  globalThis.window = /** @type {any} */ ({
    innerWidth: 500,
    innerHeight: 800,
    addEventListener() {},
    removeEventListener() {},
  });
  try {
    render(
      h(RcMenu, {
        minWidth: '260px',
        trigger: h('button', { type: 'button', id: 'edge-menu-btn' }, 'Menu'),
        items: [{ label: 'Action' }],
      }),
      root,
    );
    const wrap = root.findOne((el) => el.className === 'rc-menu-trigger');
    wrap.getBoundingClientRect = () => ({ left: 420, right: 480, top: 40, bottom: 72, width: 60, height: 32 });

    const btn = doc.getElementById('edge-menu-btn');
    btn.dispatchEvent({ type: 'click' });
    await flush();

    const panel = root.findOne((el) => el.className.includes('rc-menu-panel'));
    assert.ok(panel);
    // viewportW (500) - minWidth (260) - 4 = 236px
    assert.equal(panel.style.getPropertyValue('left'), '236px');
  } finally {
    render(null, root);
    globalThis.document = prevDoc;
    if (prevWin === undefined) delete globalThis.window;
    else globalThis.window = prevWin;
  }
});

test('RcSlider wires field.forId onto <input type="range"> when id is omitted', () => {
  const inheritedSsr = renderToString(
    h(RcField, { label: 'Gain', forId: 'gain-slider' }, h(RcSlider, { value: 50 })),
  );
  assert.match(inheritedSsr, /<input[^>]*id="gain-slider"[^>]*type="range"/);

  const explicitSsr = renderToString(
    h(RcField, { label: 'Gain', forId: 'gain-slider' }, h(RcSlider, { id: 'custom-slider', value: 50 })),
  );
  assert.match(explicitSsr, /<input[^>]*id="custom-slider"[^>]*type="range"/);
});
