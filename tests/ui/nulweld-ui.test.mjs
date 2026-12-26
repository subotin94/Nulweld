import test from 'node:test';
import assert from 'node:assert/strict';

import {
  h,
  html,
  signal,
  inject,
  createApp,
  render,
  renderToString,
} from '../../packages/core/index.js';

import {
  nulweldUI,
  THEME_TOKEN,
  DIALOG_TOKEN,
  TOAST_TOKEN,
  applyThemeClass,
  createThemeService,
  createDialogService,
  createToastService,
  RcLayout,
  RcButton,
  RcCard,
  RcField,
  RcInput,
  RcSelect,
  RcBadge,
  RcAlert,
  RcToggle,
  RcCheckbox,
  RcSpinner,
  RcTabs,
  RcTable,
  RcDialogHost,
  RcToastHost,
  RcChip,
  RcAccordion,
  RcProgressBar,
  RcSlider,
  RcRadioGroup,
  RcPaginator,
  RcTooltip,
  RcIcon,
  RcMenu,
  RcNavbar,
  RcInfiniteScroll,
} from '../../packages/ui/index.js';

import { createMockDOM, withMockDOM } from './_mock-dom.mjs';

// ---------------------------------------------------------------------------
// 1. SSR Rendering Tests for All 15 Nulweld UI Components
// ---------------------------------------------------------------------------

test('SSR: RcLayout renders navbar, sidebar, main content, and works standalone without crashing', () => {
  const html = renderToString(
    h(
      RcLayout,
      {
        title: 'Nulweld',
        navbar: h('span', null, 'Nav Actions'),
        sidebar: h('a', { href: '/orders', class: 'rc-nav-link' }, 'Orders'),
      },
      h('h1', null, 'Dashboard'),
    ),
  );

  assert.match(html, /class="rc-layout"/);
  assert.match(html, /Nulweld/);
  assert.match(html, /Nav Actions/);
  assert.match(html, /rc-layout-sidebar/);
  assert.match(html, /Orders/);
  assert.match(html, /Dashboard/);
});

test('SSR: RcButton renders variant, status, size, loading spinner, and escapes XSS text', () => {
  const primary = renderToString(
    h(RcButton, { variant: 'outline', status: 'danger', size: 'lg' }, 'Delete <script>x</script>'),
  );
  assert.match(primary, /<button\b[^>]*rcButton=""/);
  assert.match(primary, /rc-button rc-button-outline rc-button-danger rc-button-lg/);
  assert.match(primary, /&lt;script&gt;x&lt;\/script&gt;/);
  assert.doesNotMatch(primary, /<script>/);

  const loading = renderToString(h(RcButton, { loading: true }, 'Saving'));
  assert.match(loading, /rc-button-loading/);
  assert.match(loading, /rc-button-spinner/);
  assert.match(loading, /aria-busy="true"/);
  assert.match(loading, /disabled/);
});

test('SSR: RcCard renders title, subtitle, headerActions, status accent, body, and footer', () => {
  const html = renderToString(
    h(
      RcCard,
      {
        title: 'Revenue',
        subtitle: 'Q4 Summary',
        headerActions: h(RcBadge, { status: 'success' }, '+18%'),
        footer: h(RcButton, { size: 'sm' }, 'Export'),
        status: 'primary',
        shadow: true,
        size: 'lg',
      },
      h('p', null, 'Card body content'),
    ),
  );
  assert.match(html, /<rc-card\b/);
  assert.match(html, /rc-card rc-card-padded rc-card-shadow rc-card-bordered rc-card-lg rc-card-status-primary/);
  assert.match(html, /Revenue/);
  assert.match(html, /Q4 Summary/);
  assert.match(html, /\+18%/);
  assert.match(html, /Card body content/);
  assert.match(html, /Export/);
});

test('SSR: RcField renders golden Resolve form-field pattern with hint and error precedence', () => {
  const withHint = renderToString(
    h(
      RcField,
      { label: 'Order Number', forId: 'ord-num', hint: 'Format: ORD-001', required: true },
      h(RcInput, { id: 'ord-num', value: 'ORD-100', placeholder: 'Enter order' }),
    ),
  );
  assert.match(withHint, /class="rc-field"/);
  assert.match(withHint, /class="rc-field-label"[^>]*for="ord-num"/);
  assert.match(withHint, /rc-field-required/);
  assert.match(withHint, /class="rc-field-hint">Format: ORD-001/);

  const withError = renderToString(
    h(
      RcField,
      { label: 'Amount', forId: 'amt', hint: 'Numeric', error: 'Amount is required' },
      h(RcInput, { id: 'amt', status: 'danger', value: '' }),
    ),
  );
  assert.match(withError, /class="rc-field-error"[^>]*role="alert">Amount is required/);
  assert.doesNotMatch(withError, /rc-field-hint/);
  assert.match(withError, /aria-invalid="true"/);
});

test('SSR: RcInput supports text, textarea, sizes, statuses, and Signal values', () => {
  const valSig = signal('Acme Corp');
  const inputHtml = renderToString(
    h(RcInput, { id: 'cust', value: valSig, size: 'sm', status: 'success', placeholder: 'Customer' }),
  );
  assert.match(inputHtml, /rc-input rc-input-sm rc-input-success/);
  assert.match(inputHtml, /value="Acme Corp"/);

  const areaHtml = renderToString(h(RcInput, { type: 'textarea', value: 'Notes here' }));
  assert.match(areaHtml, /<textarea[^>]*rc-input[^>]*>Notes here<\/textarea>/);
});

test('SSR: RcSelect renders 1:1 <rc-select> trigger and displays selected label', () => {
  const html = renderToString(
    h(RcSelect, {
      id: 'status-select',
      value: 'shipped',
      placeholder: 'All statuses',
      options: [
        { value: 'draft', label: 'Draft' },
        { value: 'shipped', label: 'Shipped' },
      ],
    }),
  );
  assert.match(html, /rc-select-host/);
  assert.match(html, /<rc-select\b[^>]*id="status-select"/);
  assert.match(html, /Shipped/);
});

test('SSR: RcBadge, RcAlert, RcToggle, RcCheckbox, RcSpinner render 1:1 Resolve Components DOM', () => {
  const badgeHtml = renderToString(
    h(RcBadge, { status: 'warning', variant: 'outline', size: 'sm' }, 'Pending'),
  );
  assert.match(badgeHtml, /<rc-badge>/);
  assert.match(badgeHtml, /rc-badge rc-badge-warning rc-badge-sm rc-badge-outline/);
  assert.match(badgeHtml, /Pending/);

  const alertHtml = renderToString(
    h(RcAlert, { status: 'danger', title: 'Sync Failed', closable: true }, 'Retry later'),
  );
  assert.match(alertHtml, /<rc-alert>/);
  assert.match(alertHtml, /role="alert"/);
  assert.match(alertHtml, /rc-alert rc-alert-danger rc-alert-subtle/);
  assert.match(alertHtml, /Sync Failed/);
  assert.match(alertHtml, /rc-alert-close/);

  const toggleHtml = renderToString(h(RcToggle, { checked: true, label: 'Dark Mode' }));
  assert.match(toggleHtml, /<rc-toggle\b/);
  assert.match(toggleHtml, /rc-toggle rc-toggle-md rc-toggle-checked/);
  assert.match(toggleHtml, /role="switch"/);
  assert.match(toggleHtml, /aria-checked="true"/);
  assert.match(toggleHtml, /Dark Mode/);

  const checkHtml = renderToString(
    h(RcCheckbox, { checked: true, label: 'Accept terms', status: 'success' }),
  );
  assert.match(checkHtml, /<rc-checkbox>/);
  assert.match(checkHtml, /rc-checkbox rc-checkbox-md rc-checkbox-checked rc-checkbox-success/);
  assert.match(checkHtml, /rc-checkbox-icon/);

  const spinHtml = renderToString(h(RcSpinner, { size: 'lg', status: 'info', message: 'Loading orders' }));
  assert.match(spinHtml, /<rc-spinner\b/);
  assert.match(spinHtml, /role="status"/);
  assert.match(spinHtml, /rc-spinner rc-spinner-lg rc-spinner-info/);
  assert.match(spinHtml, /Loading orders/);
});

test('SSR: RcTabs renders tablist, active tab, and active tabpanel content', () => {
  const html = renderToString(
    h(RcTabs, {
      id: 'prod-tabs',
      activeId: 'specs',
      onChange: () => {},
      tabs: [
        { id: 'overview', label: 'Overview', content: 'Overview body' },
        { id: 'specs', label: 'Specs', content: () => h('p', null, 'Technical specs') },
      ],
    }),
  );
  assert.match(html, /role="tablist"/);
  assert.match(html, /id="prod-tabs-tab-specs"[^>]*aria-selected="true"/);
  assert.match(html, /role="tabpanel"[^>]*aria-labelledby="prod-tabs-tab-specs"/);
  assert.match(html, /Technical specs/);
  assert.doesNotMatch(html, /Overview body/);
});

test('SSR: RcTable renders columns, sort aria-sort, custom renderers, and empty state', () => {
  const html = renderToString(
    h(RcTable, {
      columns: [
        { key: 'id', label: 'ID', sortable: true },
        { key: 'total', label: 'Total', align: 'right', render: (r) => `$${r.total}` },
      ],
      rows: [{ id: 'ORD-1', total: 420 }],
      sortKey: 'id',
      sortDir: 'desc',
      onSort: () => {},
    }),
  );
  assert.match(html, /aria-sort="descending"/);
  assert.match(html, /rc-sort-header-active/);
  assert.match(html, /rc-align-right/);
  assert.match(html, /\$420/);

  const emptyHtml = renderToString(
    h(RcTable, {
      columns: [{ key: 'id', label: 'ID' }],
      rows: [],
      emptyText: 'No orders match filter',
    }),
  );
  assert.match(emptyHtml, /rc-table-no-data-row/);
  assert.match(emptyHtml, /No orders match filter/);
});

// ---------------------------------------------------------------------------
// 2. Service & Plugin Unit Tests (Theme, Dialog, Toast)
// ---------------------------------------------------------------------------

test('nulweldUI plugin: metadata, default & custom stylesHref, and DI provisioning', async () => {
  const plugin = nulweldUI();
  assert.equal(plugin.name, '@nulweld/ui');
  assert.equal(plugin.version, '0.1.0');
  assert.deepEqual(plugin.styles, ['/packages/styles/nulweld-styles.css']);

  const noCssPlugin = nulweldUI({ stylesHref: null });
  assert.deepEqual(noCssPlugin.styles, []);

  await withMockDOM(({ document, documentElement, head }) => {
    const rootEl = document.createElement('div');
    document.body.appendChild(rootEl);

    const app = createApp(() => h('div', null, 'root'));
    app.use(nulweldUI({ theme: 'default' }));
    app.mount(rootEl);

    // Stylesheet link adopted into document.head
    const adoptedLink = head.querySelector(
      (el) => el.localName === 'link' && el.getAttribute('href') === '/packages/styles/nulweld-styles.css',
    );
    assert.ok(adoptedLink, 'Expected nulweld-styles.css <link> to be adopted into document.head');

    const themeSvc = app.inject(THEME_TOKEN);
    const dialogSvc = app.inject(DIALOG_TOKEN);
    const toastSvc = app.inject(TOAST_TOKEN);

    assert.ok(themeSvc);
    assert.ok(dialogSvc);
    assert.ok(toastSvc);
    assert.equal(themeSvc.theme.value, 'default');
    assert.equal(documentElement.classList.contains('rc-theme-default'), true);

    themeSvc.toggleTheme();
    assert.equal(themeSvc.theme.value, 'dark');
    assert.equal(documentElement.classList.contains('rc-theme-dark'), true);
    assert.equal(documentElement.classList.contains('rc-theme-default'), false);

    themeSvc.setTheme('default');
    assert.equal(documentElement.classList.contains('rc-theme-default'), true);
    assert.equal(documentElement.classList.contains('rc-theme-dark'), false);

    app.unmount();
    assert.equal(
      head.querySelector((el) => el.localName === 'link'),
      null,
      'Expected adopted stylesheet link to be cleaned up on unmount',
    );
  });
});

test('Dialog service: open/close idempotency, render fn, confirm() true/false, SSR host', async () => {
  const svc = createDialogService();
  let closeCalls = 0;
  let lastResult = null;

  const ref = svc.open({
    title: 'Create Order',
    size: 'lg',
    content: ({ close }) => h(RcButton, { onClick: () => close('saved') }, 'Save'),
    onClose: (res) => {
      closeCalls++;
      lastResult = res;
    },
  });

  assert.equal(svc.dialogs.value.length, 1);

  // SSR render of open dialog via RcDialogHost
  const ssrHtml = renderToString(h(RcDialogHost, { service: svc }));
  assert.match(ssrHtml, /<dialog\b[^>]*\bopen\b/);
  assert.match(ssrHtml, /class="rc-dialog-native rc-dialog-lg"/);
  assert.match(ssrHtml, /<rc-dialog-container\b[^>]*class="rc-dialog"/);
  assert.match(ssrHtml, /Create Order/);
  assert.match(ssrHtml, /Save/);

  ref.close('saved');
  ref.close('ignored-second-call');
  assert.equal(svc.dialogs.value.length, 0);
  assert.equal(closeCalls, 1);
  assert.equal(lastResult, 'saved');

  // Confirm promise resolves false when dismissed
  const pCancel = svc.confirm({ title: 'Delete?', message: 'Proceed?' });
  assert.equal(svc.dialogs.value.length, 1);
  svc.dialogs.value[0].close(false);
  assert.equal(await pCancel, false);

  // Confirm promise resolves true when confirmed
  const pOk = svc.confirm({ title: 'Approve?', message: 'Approve order?' });
  svc.dialogs.value[0].close(true);
  assert.equal(await pOk, true);
});

test('Toast service: show, string shorthand, dismiss, auto-dismiss timer, SSR host', async () => {
  const svc = createToastService();
  const id1 = svc.show({ title: 'Saved', message: 'Order ORD-42 created', status: 'success', durationMs: 0 });
  const id2 = svc.show('Quick note');

  assert.equal(svc.toasts.value.length, 2);
  assert.equal(svc.toasts.value[1].status, 'info');

  const ssrHtml = renderToString(h(RcToastHost, { service: svc }));
  assert.match(ssrHtml, /rc-toast-container/);
  assert.match(ssrHtml, /rc-toast-success/);
  assert.match(ssrHtml, /Order ORD-42 created/);
  assert.match(ssrHtml, /Quick note/);

  svc.dismiss(id1);
  assert.equal(svc.toasts.value.length, 1);
  assert.equal(svc.toasts.value[0].id, id2);

  // Short auto-dismiss timer
  svc.show({ message: 'Transient', durationMs: 25 });
  assert.equal(svc.toasts.value.length, 2);
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(svc.toasts.value.length, 1);

  svc.clear();
  assert.equal(svc.toasts.value.length, 0);
});

// ---------------------------------------------------------------------------
// 3. Interactive DOM Integration Tests (with Mock DOM)
// ---------------------------------------------------------------------------

test('Interactive DOM: createApp + nulweldUI mounts theme, dialogs, toasts, and user interactions', async () => {
  await withMockDOM(async ({ document, documentElement }) => {
    const container = document.createElement('div');
    document.body.appendChild(container);

    let capturedTheme = null;
    let capturedDialog = null;
    let capturedToast = null;
    let sortedArgs = null;
    let clickedRow = null;
    let selectVal = null;
    let toggleVal = null;
    let checkboxVal = null;
    let activeTab = 'one';
    let alertClosed = false;

    function DemoRoot() {
      const theme = inject(THEME_TOKEN);
      const dialog = inject(DIALOG_TOKEN);
      const toast = inject(TOAST_TOKEN);
      capturedTheme = theme;
      capturedDialog = dialog;
      capturedToast = toast;

      return h(
        RcLayout,
        { title: 'App' },
        h(
          RcAlert,
          {
            status: 'info',
            title: 'Notice',
            closable: true,
            onClose: () => {
              alertClosed = true;
            },
          },
          'Dismissible alert',
        ),
        h(RcSelect, {
          id: 'sel',
          value: 'a',
          options: [
            { value: 'a', label: 'Alpha' },
            { value: 'b', label: 'Beta' },
          ],
          onChange: (val) => {
            selectVal = val;
          },
        }),
        h(RcToggle, {
          checked: false,
          label: 'Auto-sync',
          onChange: (checked) => {
            toggleVal = checked;
          },
        }),
        h(RcCheckbox, {
          checked: false,
          label: 'Confirm',
          onChange: (checked) => {
            checkboxVal = checked;
          },
        }),
        h(RcTabs, {
          tabs: [
            { id: 'one', label: 'First', content: 'Panel One' },
            { id: 'two', label: 'Second', content: 'Panel Two' },
          ],
          onChange: (id) => {
            activeTab = id;
          },
        }),
        h(RcTable, {
          columns: [{ key: 'name', label: 'Name', sortable: true }],
          rows: [{ id: '1', name: 'Widget' }],
          sortKey: 'name',
          sortDir: 'asc',
          onSort: (key, dir) => {
            sortedArgs = [key, dir];
          },
          onRowClick: (row) => {
            clickedRow = row;
          },
        }),
      );
    }

    const app = createApp(DemoRoot);
    app.use(nulweldUI({ theme: 'default' }));
    app.mount(container);

    assert.equal(documentElement.classList.contains('rc-theme-default'), true);

    // Select open + option pick -> passes (value, event)
    const selectTrigger = container.querySelector((el) => el.localName === 'rc-select');
    assert.ok(selectTrigger, 'Expected <rc-select> trigger');
    selectTrigger.dispatchEvent({ type: 'click' });
    const betaOption = container
      .querySelectorAll((el) => el.classList.contains('rc-select-option'))
      .find((opt) => opt.textContent.includes('Beta'));
    assert.ok(betaOption, 'Expected Beta option in open dropdown');
    betaOption.dispatchEvent({ type: 'click' });
    assert.equal(selectVal, 'b');

    // Toggle click -> passes (checked, event)
    const switchEl = container.querySelector((el) => el.getAttribute('role') === 'switch');
    assert.ok(switchEl);
    switchEl.dispatchEvent({ type: 'click' });
    assert.equal(toggleVal, true);

    // Checkbox change -> passes (checked, event)
    const cbEl = container.querySelector((el) => el.classList.contains('rc-checkbox-input'));
    assert.ok(cbEl);
    cbEl.checked = true;
    cbEl.dispatchEvent({ type: 'change' });
    assert.equal(checkboxVal, true);

    // Tabs click -> switches uncontrolled panel & notifies onChange
    const tab2 = container.querySelector(
      (el) => el.getAttribute('role') === 'tab' && el.textContent.includes('Second'),
    );
    assert.ok(tab2);
    tab2.dispatchEvent({ type: 'click' });
    assert.equal(activeTab, 'two');
    assert.match(container.textContent, /Panel Two/);

    // Table sort header button click & row click
    const th = container.querySelector((el) => el.classList.contains('rc-sort-header'));
    assert.ok(th);
    const sortBtn = th.querySelector((el) => el.localName === 'button');
    assert.ok(sortBtn);
    sortBtn.dispatchEvent({ type: 'click' });
    assert.deepEqual(sortedArgs, ['name', 'desc']);

    const row = container.querySelector((el) => el.classList.contains('rc-row-clickable'));
    assert.ok(row);
    row.dispatchEvent({ type: 'click' });
    assert.deepEqual(clickedRow, { id: '1', name: 'Widget' });

    // Alert dismiss button triggers controlled onClose callback
    const alertCloseBtn = container.querySelector((el) => el.classList.contains('rc-alert-close'));
    assert.ok(alertCloseBtn);
    alertCloseBtn.dispatchEvent({ type: 'click' });
    assert.equal(alertClosed, true);

    // Dialog open -> native <dialog> showModal() called & Escape cancel closes
    capturedDialog.open({ title: 'Modal Test', content: 'Hello dialog' });
    const dlg = container.querySelector((el) => el.localName === 'dialog');
    assert.ok(dlg, 'Expected <dialog> to mount in RcDialogHost');
    assert.equal(dlg.open, true, 'Expected showModal() to open native <dialog>');

    dlg.dispatchEvent({ type: 'cancel' });
    assert.equal(capturedDialog.dialogs.value.length, 0);

    // Dialog backdrop click closes dialog
    capturedDialog.open({ title: 'Backdrop Test', content: 'Click outside' });
    const dlg2 = container.querySelector((el) => el.localName === 'dialog');
    assert.ok(dlg2);
    dlg2.dispatchEvent({ type: 'click', target: dlg2, currentTarget: dlg2 });
    assert.equal(capturedDialog.dialogs.value.length, 0);

    // Dialog confirm button click resolves true
    const confirmPromise = capturedDialog.confirm({
      title: 'Confirm Action',
      message: 'Are you sure?',
      confirmText: 'Yes, Proceed',
    });
    const confirmBtn = container
      .querySelectorAll((el) => el.localName === 'button')
      .find((b) => b.textContent.includes('Yes, Proceed'));
    assert.ok(confirmBtn, 'Expected confirm button in modal');
    confirmBtn.dispatchEvent({ type: 'click' });
    assert.equal(await confirmPromise, true);

    // Toast show + dismiss button click
    capturedToast.show({ title: 'Done', message: 'Saved successfully', status: 'success', durationMs: 0 });
    assert.equal(capturedToast.toasts.value.length, 1);
    const toastClose = container.querySelector((el) => el.classList.contains('rc-toast-close'));
    assert.ok(toastClose, 'Expected toast close button');
    toastClose.dispatchEvent({ type: 'click' });
    assert.equal(capturedToast.toasts.value.length, 0);

    // Theme toggle updates documentElement class
    capturedTheme.toggleTheme();
    assert.equal(documentElement.classList.contains('rc-theme-dark'), true);

    app.unmount();
  });
});

test('applyThemeClass validates theme names against whitespace/injection and avoids duplicate calls on mount/setTheme', async () => {
  await withMockDOM(({ document, documentElement }) => {
    // Strict classList throws on spaces — applyThemeClass must sanitize invalid names cleanly
    assert.throws(() => documentElement.classList.add('bad class'), /InvalidCharacterError|space/i);

    applyThemeClass('dark mode');
    assert.equal(documentElement.classList.contains('rc-theme-default'), true);
    assert.equal(documentElement.dataset.rcTheme, 'default');

    applyThemeClass('valid_theme-2');
    assert.equal(documentElement.classList.contains('rc-theme-valid_theme-2'), true);

    // Track classList.add invocations during nulweldUI mount + setTheme
    let addCalls = 0;
    const origAdd = documentElement.classList.add.bind(documentElement.classList);
    documentElement.classList.add = (...tokens) => {
      addCalls++;
      return origAdd(...tokens);
    };

    const rootEl = document.createElement('div');
    document.body.appendChild(rootEl);
    const app = createApp(() => h('div', null, 'root'));
    app.use(nulweldUI({ theme: 'default', stylesHref: null }));
    app.mount(rootEl);

    assert.equal(addCalls, 1, 'nulweldUI mount must apply theme class exactly once');

    const themeSvc = app.inject(THEME_TOKEN);
    themeSvc.setTheme('dark');
    assert.equal(addCalls, 2, 'setTheme() must apply theme class once (not twice via effect + direct call)');
    assert.equal(documentElement.classList.contains('rc-theme-dark'), true);

    themeSvc.setTheme('invalid theme name!');
    assert.equal(themeSvc.theme.value, 'default');
    assert.equal(documentElement.classList.contains('rc-theme-default'), true);

    app.unmount();
  });
});

test('createThemeService works standalone in SSR without document', () => {
  const svc = createThemeService('dark');
  assert.equal(svc.theme.value, 'dark');
  svc.toggleTheme();
  assert.equal(svc.theme.value, 'default');
  svc.setTheme('high-contrast');
  assert.equal(svc.theme.value, 'high-contrast');
});

test('html tagged template integration renders Nulweld UI components cleanly', () => {
  const rendered = renderToString(html`
    <${RcLayout} title="Nulweld" navbar=${html`<${RcBadge} status="success">0 Dependencies<//>`}>
      <${RcCard} title="Quick Order" subtitle="Create an order">
        <${RcField} label="Customer" forId="cust-name" required=${true}>
          <${RcInput} id="cust-name" value="Contoso" placeholder="Customer name" />
        <//>
        <${RcButton} variant="filled" status="primary">Submit<//>
      <//>
    <//>
  `);
  assert.match(rendered, /Nulweld/);
  assert.match(rendered, /0 Dependencies/);
  assert.match(rendered, /Quick Order/);
  assert.match(rendered, /value="Contoso"/);
  assert.match(rendered, /Submit/);
});

test('barrel export smoke test: all newly aligned Resolve Components render cleanly from @nulweld/ui', () => {
  const rendered = renderToString(html`
    <div>
      <${RcNavbar}><span>Nav</span><//>
      <${RcChip} status="primary" closeable=${true}>Tag<//>
      <${RcIcon} name="checkmark" status="success" />
      <${RcProgressBar} value=${72} showValue=${true} label="Build" />
      <${RcTooltip} text="Helpful tip"><button rcButton="">Hover</button><//>
      <${RcRadioGroup}
        value="a"
        options=${[{ value: 'a', label: 'A' }, { value: 'b', label: 'B' }]}
      />
      <${RcSlider} value=${40} min=${0} max=${100} showValue=${true} unit="%" />
      <${RcAccordion} items=${[{ id: '1', title: 'FAQ', content: 'Answer' }]} />
      <${RcPaginator} length=${50} pageSize=${10} pageIndex=${0} />
      <${RcMenu} trigger=${h(RcButton, null, 'Actions')} items=${[{ label: 'Edit' }]} />
    </div>
  `);
  for (const tag of [
    '<rc-navbar',
    '<rc-chip',
    '<rc-icon',
    '<rc-progress-bar',
    'rc-tooltip-host',
    '<rc-radio-group',
    '<rc-slider',
    '<rc-accordion',
    '<rc-paginator',
    'rc-menu-host',
  ]) {
    assert.ok(rendered.includes(tag), `Expected barrel SSR output to include ${tag}`);
  }
});

test('Interactive DOM: RcInfiniteScroll and RcSelect effects do not churn observers or double-render on unrelated parent updates', async () => {
  await withMockDOM(async ({ document }) => {
    const prevWindow = globalThis.window;
    const prevIO = globalThis.IntersectionObserver;
    let obsConstructs = 0;
    let obsDisconnects = 0;
    globalThis.window = /** @type {any} */ ({
      innerHeight: 800,
      innerWidth: 1200,
      addEventListener() {},
      removeEventListener() {},
    });
    globalThis.IntersectionObserver = /** @type {any} */ (
      class MockIO {
        constructor() {
          obsConstructs++;
        }
        observe() {}
        unobserve() {}
        disconnect() {
          obsDisconnects++;
        }
      }
    );

    const origRender = RcSelect.prototype.render;
    let selectRenders = 0;
    RcSelect.prototype.render = function (...args) {
      selectRenders++;
      return origRender.apply(this, args);
    };

    try {
      const container = document.createElement('div');
      document.body.appendChild(container);
      const tick = signal(0);
      const hasMore = signal(true);

      function Host() {
        return h(
          'div',
          { 'data-tick': String(tick.value) },
          h(
            RcInfiniteScroll,
            { hasMore: hasMore.value, loading: false, onLoadMore: () => {} },
            h('p', null, `tick-${tick.value}`),
          ),
          h(RcSelect, {
            value: 'a',
            options: [
              { value: 'a', label: 'Alpha' },
              { value: 'b', label: 'Beta' },
            ],
          }),
        );
      }

      render(h(Host), container);
      assert.equal(obsConstructs, 1);
      assert.equal(obsDisconnects, 0);

      // Open RcSelect and attach a bounding-rect spy
      let rectCalls = 0;
      const trigger = container.querySelector((el) => el.localName === 'rc-select');
      assert.ok(trigger);
      trigger.getBoundingClientRect = () => {
        rectCalls++;
        return { top: 100, bottom: 130, left: 10, right: 210, width: 200, height: 30 };
      };
      trigger.dispatchEvent({ type: 'click' });
      assert.equal(rectCalls, 1);

      // Unrelated parent updates must NOT recreate IntersectionObserver, re-measure rect, or double-render RcSelect
      selectRenders = 0;
      rectCalls = 0;
      tick.value = 1;
      tick.value = 2;
      tick.value = 3;
      assert.equal(obsConstructs, 1, 'RcInfiniteScroll must not recreate IntersectionObserver on unrelated parent renders');
      assert.equal(obsDisconnects, 0, 'RcInfiniteScroll must not disconnect IntersectionObserver on unrelated parent renders');
      assert.equal(rectCalls, 0, 'RcSelect must not re-measure overlay geometry on unrelated parent renders');
      assert.equal(selectRenders, 3, 'RcSelect must render exactly once per parent update (no overlayStyle double-render)');

      // Actually changing hasMore DOES disconnect the observer cleanly
      hasMore.value = false;
      assert.equal(obsDisconnects, 1);

      render(null, container);
    } finally {
      RcSelect.prototype.render = origRender;
      if (prevWindow === undefined) delete globalThis.window;
      else globalThis.window = prevWindow;
      if (prevIO === undefined) delete globalThis.IntersectionObserver;
      else globalThis.IntersectionObserver = prevIO;
    }
  });
});
