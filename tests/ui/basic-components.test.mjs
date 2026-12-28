import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { h, render, renderToString, signal, createApp } from '../../packages/core/index.js';
import { nulweldComponents } from '../../packages/components/services.js';
import {
  NcLayout,
  NcNavbar,
  NcNavbarBrand,
  NcNavbarSpacer,
  NcNavbarActions,
  NcNavbarRow,
  NcButton,
  NcBadge,
  NcCard,
  NcAlert,
  NcChip,
  NcSpinner,
  NcProgressBar,
  getProductionProgressStatus,
  NcIcon,
  NC_ICON_NAMES,
  NcTooltip,
} from '../../packages/components/basic-components.js';
import { MockDocument } from './_mock-dom.mjs';

describe('@nulweld/components/basic-components — Nulweld Components DOM & interaction', () => {
  it('NcButton renders <button ncButton> with exact variant/status/size/iconOnly/loading classes and blocks clicks when loading or disabled', () => {
    const ssr = renderToString(
      h(NcButton, { variant: 'outline', status: 'danger', size: 'lg', loading: true }, 'Deleting'),
    );
    assert.ok(ssr.includes('<button'));
    assert.ok(ssr.includes('ncButton'));
    assert.ok(ssr.includes('nc-button nc-button-outline nc-button-danger nc-button-lg nc-button-loading'));
    assert.ok(ssr.includes('<span class="nc-button-spinner" aria-hidden="true"></span>'));
    assert.ok(ssr.includes('aria-busy="true"'));
    assert.ok(ssr.includes('disabled'));

    const doc = new MockDocument();
    const container = doc.createElement('div');
    let clicks = 0;

    render(h(NcButton, { iconOnly: true, onClick: () => { clicks++; } }, h(NcIcon, { name: 'plus' })), container);
    const btn = container.querySelector('button');
    assert.equal(btn.hasAttribute('ncButton'), true);
    assert.ok(btn.getAttribute('class').includes('nc-button-icon-only'));
    btn.dispatchEvent('click');
    assert.equal(clicks, 1);

    // Disabled and loading both block clicks
    render(h(NcButton, { disabled: true, onClick: () => { clicks++; } }, 'Off'), container);
    container.querySelector('button').dispatchEvent('click');
    assert.equal(clicks, 1);

    render(h(NcButton, { loading: true, onClick: () => { clicks++; } }, 'Busy'), container);
    container.querySelector('button').dispatchEvent('click');
    assert.equal(clicks, 1);
  });

  it('NcBadge renders <nc-badge><span class="nc-badge nc-badge-<status> nc-badge-<size>"> including info/secondary/outline', () => {
    const ssr = renderToString(h(NcBadge, { status: 'success', size: 'sm' }, 'Active'));
    assert.equal(ssr, '<nc-badge><span class="nc-badge nc-badge-success nc-badge-sm">Active</span></nc-badge>');

    const infoSsr = renderToString(h(NcBadge, { status: 'info', variant: 'outline' }, 'Note'));
    assert.equal(infoSsr, '<nc-badge><span class="nc-badge nc-badge-info nc-badge-md nc-badge-outline">Note</span></nc-badge>');

    // L-14: Unsupported size (e.g. 'lg') normalizes to 'md'
    const fallbackSsr = renderToString(h(NcBadge, { status: 'primary', size: /** @type {any} */ ('lg') }, 'Fallback'));
    assert.equal(fallbackSsr, '<nc-badge><span class="nc-badge nc-badge-primary nc-badge-md">Fallback</span></nc-badge>');
  });

  it('NcCard renders <nc-card><div class="nc-card ..."> with real padded/bordered/shadow classes and friendly slots', () => {
    const ssr = renderToString(
      h(
        NcCard,
        {
          title: 'Orders',
          subtitle: 'Live summary',
          headerActions: h(NcBadge, { status: 'primary' }, '12'),
          footer: h('span', null, 'Updated now'),
          shadow: true,
          padding: true,
          bordered: true,
        },
        h('p', null, 'Body content'),
      ),
    );
    assert.ok(ssr.startsWith('<nc-card>'));
    assert.ok(ssr.includes('class="nc-card nc-card-padded nc-card-shadow nc-card-bordered"'));
    assert.ok(ssr.includes('nc-card-title'));
    assert.ok(ssr.includes('Orders'));
    assert.ok(ssr.includes('Live summary'));
    assert.ok(ssr.includes('Body content'));
    assert.ok(ssr.includes('Updated now'));
  });

  it('NcAlert renders <nc-alert><div class="nc-alert ..."> with status icon, title, action, and dismissible/closable support', () => {
    const ssr = renderToString(
      h(
        NcAlert,
        { status: 'warning', variant: 'filled', title: 'Attention', dismissible: true, action: 'Retry' },
        'Check required fields.',
      ),
    );
    assert.ok(ssr.startsWith('<nc-alert>'));
    assert.ok(ssr.includes('class="nc-alert nc-alert-warning nc-alert-filled" role="alert"'));
    assert.ok(ssr.includes('data-icon="alert-triangle"'));
    assert.ok(ssr.includes('<p class="nc-alert-title">Attention</p>'));
    assert.ok(ssr.includes('class="nc-alert-retry"'));
    assert.ok(ssr.includes('class="nc-alert-close"'));

    // Interaction: closable fires onClose; uncontrolled dismisses itself
    const doc = new MockDocument();
    const container = doc.createElement('div');
    let closed = 0;
    render(h(NcAlert, { closable: true, onClose: () => { closed++; } }, 'Msg'), container);
    container.querySelector('.nc-alert-close').dispatchEvent('click');
    assert.equal(closed, 1);

    render(h(NcAlert, { dismissible: true }, 'Auto-hide'), container);
    assert.ok(container.querySelector('nc-alert'));
    container.querySelector('.nc-alert-close').dispatchEvent('click');
    assert.equal(container.querySelector('nc-alert'), null);
  });

  it('NcChip renders <nc-chip> with status, size, icon, selected, clickable, and closeable behaviors', () => {
    const doc = new MockDocument();
    const container = doc.createElement('div');
    let clicks = 0;
    let closes = 0;

    render(
      h(
        NcChip,
        {
          status: 'primary',
          size: 'sm',
          icon: 'star',
          selected: true,
          closeable: true,
          onClick: () => { clicks++; },
          onClose: () => { closes++; },
        },
        'Resolve',
      ),
      container,
    );

    const chip = container.querySelector('.nc-chip');
    assert.ok(container.querySelector('nc-chip'));
    assert.ok(chip.getAttribute('class').includes('nc-chip nc-chip-primary nc-chip-sm nc-chip-selected nc-chip-clickable'));
    assert.equal(chip.getAttribute('role'), 'button');
    assert.equal(chip.getAttribute('aria-pressed'), 'true');
    assert.ok(chip.querySelector('.nc-chip-icon'));
    assert.equal(chip.querySelector('.nc-chip-label').textContent, 'Resolve');

    chip.dispatchEvent('click');
    assert.equal(clicks, 1);
    assert.equal(closes, 0);

    chip.querySelector('.nc-chip-close').dispatchEvent('click');
    assert.equal(closes, 1);
    assert.equal(clicks, 1); // close button does not fire chip onClick
  });

  it('NcSpinner renders <nc-spinner> with exact size/status classes, aria attributes, and optional message', () => {
    const ssr = renderToString(h(NcSpinner, { status: 'success', size: 'lg', message: 'Syncing...' }));
    assert.equal(
      ssr,
      '<nc-spinner role="status" aria-label="Syncing..." aria-live="polite" class="nc-spinner nc-spinner-lg nc-spinner-success"><span class="nc-spinner-icon" aria-hidden="true"></span><span class="nc-spinner-message">Syncing...</span></nc-spinner>',
    );
  });

  it('NcProgressBar renders both linear and circular <nc-progress-bar> variants plus getProductionProgressStatus', () => {
    const linear = renderToString(
      h(NcProgressBar, { value: 72, status: 'info', striped: true, label: 'Build' }),
    );
    assert.ok(linear.includes('<nc-progress-bar'));
    assert.ok(linear.includes('nc-progress-bar nc-progress-bar-info nc-progress-bar-striped'));
    assert.ok(linear.includes('aria-valuenow="72"'));
    assert.ok(linear.includes('class="nc-progress-bar-label"'));
    assert.ok(linear.includes('72%'));
    assert.ok(linear.includes('style="width:72%"'));

    const circular = renderToString(
      h(NcProgressBar, { value: 85, variant: 'circular', size: 'sm', status: 'success', label: 'QA' }),
    );
    assert.ok(circular.includes('nc-progress-bar-circular nc-progress-bar-circular-sm nc-progress-bar-success'));
    assert.ok(circular.includes('class="nc-progress-bar-ring"'));
    assert.ok(circular.includes('stroke-dashoffset:15'));
    assert.ok(circular.includes('<span class="nc-progress-bar-ring-text">85%</span>'));
    assert.ok(circular.includes('<span class="nc-progress-bar-circular-label">QA</span>'));

    assert.equal(getProductionProgressStatus(10), 'danger');
    assert.equal(getProductionProgressStatus(50), 'warning');
    assert.equal(getProductionProgressStatus(80), 'primary');
    assert.equal(getProductionProgressStatus(100), 'success');
  });

  it('NcIcon renders <nc-icon> with zero-dep inline SVG and supports all required icon names & statuses', () => {
    const required = [
      'plus', 'search', 'close', 'checkmark', 'alert-circle', 'info',
      'sun', 'moon', 'chevron-down', 'chevron-right', 'arrow-back',
      'layers', 'file-text', 'cube', 'settings', 'trash', 'edit',
    ];
    for (const name of required) {
      assert.ok(NC_ICON_NAMES.includes(name), `Missing built-in icon: ${name}`);
      const ssr = renderToString(h(NcIcon, { name, status: 'primary', size: 'sm' }));
      assert.ok(ssr.includes('<nc-icon'));
      assert.ok(ssr.includes('nc-icon nc-icon-primary'));
      assert.ok(ssr.includes('<svg'));
      assert.ok(ssr.includes('width:16px;height:16px'));
    }
  });

  it('NcTooltip shows and hides <span class="nc-tooltip-panel nc-tooltip-overlay nc-tooltip-overlay-<pos>"><span class="nc-tooltip-bubble"> on hover, focus, and Escape', () => {
    const doc = new MockDocument();
    const prevDoc = globalThis.document;
    globalThis.document = /** @type {any} */ (doc);
    const container = doc.createElement('div');
    doc.body.appendChild(container);
    try {
      render(
        h(NcTooltip, { text: 'Save changes', position: 'bottom' }, h('button', null, 'Save')),
        container,
      );

      const host = container.querySelector('.nc-tooltip-host');
      const triggerBtn = host.querySelector('button');
      assert.equal(container.querySelector('.nc-tooltip-overlay'), null);
      assert.equal(triggerBtn.getAttribute('aria-describedby'), null);

      host.dispatchEvent('mouseenter');
      const overlay = container.querySelector('.nc-tooltip-overlay');
      assert.ok(overlay);
      assert.equal(overlay.localName, 'span', 'tooltip overlay must use inline <span> inside <span class="nc-tooltip-host">');
      assert.equal(overlay.getAttribute('class'), 'nc-tooltip-panel nc-tooltip-overlay nc-tooltip-overlay-bottom');
      assert.equal(overlay.getAttribute('role'), 'tooltip');
      const bubble = overlay.querySelector('.nc-tooltip-bubble');
      assert.equal(bubble.localName, 'span');
      assert.equal(bubble.textContent, 'Save changes');
      assert.equal(triggerBtn.getAttribute('aria-describedby'), overlay.getAttribute('id'));

      // Escape dismisses hovered tooltip without moving pointer
      doc.dispatchEvent({ type: 'keydown', key: 'Escape' });
      assert.equal(container.querySelector('.nc-tooltip-overlay'), null);
      assert.equal(triggerBtn.getAttribute('aria-describedby'), null);

      host.dispatchEvent('focusin');
      assert.ok(container.querySelector('.nc-tooltip-bubble'));
      host.dispatchEvent({ type: 'keydown', key: 'Escape' });
      assert.equal(container.querySelector('.nc-tooltip-overlay'), null);

      host.dispatchEvent('focusin');
      assert.ok(container.querySelector('.nc-tooltip-bubble'));
      host.dispatchEvent('focusout');
      assert.equal(container.querySelector('.nc-tooltip-overlay'), null);

      // VNode text renders without "[object Object]"
      render(
        h(NcTooltip, { text: h('strong', null, 'Rich tip') }, h('button', null, 'Info')),
        container,
      );
      const host2 = container.querySelector('.nc-tooltip-host');
      host2.dispatchEvent('mouseenter');
      const richBubble = container.querySelector('.nc-tooltip-bubble');
      assert.ok(richBubble.querySelector('strong'));
      assert.equal(richBubble.textContent, 'Rich tip');
    } finally {
      render(null, container);
      globalThis.document = prevDoc;
    }
  });

  it('NcNavbar sub-components and NcLayout render Nulweld shell tags (<nc-layout>, <nc-navbar>, <nc-sidenav-container>, <nc-sidenav>, <nc-sidenav-content>)', () => {
    const navSsr = renderToString(
      h(
        NcNavbar,
        { color: 'primary', position: 'sticky' },
        h(NcNavbarRow, null,
          h(NcNavbarBrand, { href: '/' }, 'Resolve'),
          h(NcNavbarSpacer, null),
          h(NcNavbarActions, null, h(NcButton, { variant: 'ghost', size: 'sm' }, 'Login')),
        ),
      ),
    );
    assert.ok(navSsr.includes('<nc-navbar class="nc-navbar nc-navbar-color-primary nc-navbar-position-sticky">'));
    assert.ok(navSsr.includes('<nc-navbar-row class="nc-navbar-row">'));
    assert.ok(navSsr.includes('class="nc-navbar-brand"'));
    assert.ok(navSsr.includes('<nc-navbar-spacer class="nc-navbar-spacer"></nc-navbar-spacer>'));
    assert.ok(navSsr.includes('class="nc-navbar-actions"'));

    // NcLayout inside createApp with nulweldComponents plugin renders full shell + dialog/toast hosts
    function Shell() {
      return h(
        NcLayout,
        {
          title: 'Nulweld',
          navbar: h('span', null, 'Actions'),
          sidebar: h('nav', null, 'Links'),
        },
        h('p', null, 'Main Page'),
      );
    }

    const app = createApp(Shell).use(nulweldComponents({ stylesHref: null }));
    const layoutSsr = app.renderToString();
    assert.ok(layoutSsr.includes('<nc-layout class="nc-layout">'));
    assert.ok(layoutSsr.includes('<nc-navbar class="nc-navbar nc-navbar-color-default nc-navbar-position-sticky">'));
    assert.ok(layoutSsr.includes('<nc-sidenav-container class="nc-sidenav-container nc-layout-body">'));
    assert.ok(layoutSsr.includes('<nc-sidenav class="nc-sidenav nc-sidenav-mode-side nc-sidenav-start nc-sidenav-open"'));
    assert.ok(layoutSsr.includes('<div class="nc-sidenav-inner nc-layout-sidebar-inner"><nav>Links</nav></div>'));
    assert.ok(layoutSsr.includes('<nc-sidenav-content class="nc-sidenav-content nc-layout-main">'));
    assert.ok(layoutSsr.includes('<main class="nc-layout-content"><p>Main Page</p></main>'));
  });

  it('NcIcon rejects prototype keys (constructor/__proto__/toString) and CSS injection via size', () => {
    for (const badName of ['constructor', '__proto__', 'toString', 'hasOwnProperty']) {
      const ssr = renderToString(h(NcIcon, { name: badName }));
      assert.ok(ssr.includes('<nc-icon'), `Expected safe fallback render for name="${badName}"`);
      assert.ok(ssr.includes('<circle'), `Expected fallback dot SVG for name="${badName}"`);
    }

    // CSS declaration injection via `size` must be ignored for both string and object styles
    const injectedStr = renderToString(
      h(NcIcon, { name: 'plus', size: '16px;background:url(evil)', style: 'color:red' }),
    );
    assert.ok(!injectedStr.includes('background:url'), 'Injected CSS declaration must be stripped');
    assert.ok(injectedStr.includes('color:red'));

    const injectedObj = renderToString(
      h(NcIcon, { name: 'plus', size: 'constructor', style: { opacity: '0.5' } }),
    );
    assert.ok(!injectedObj.includes('constructor'));
    assert.ok(injectedObj.includes('opacity:0.5'));

    // Valid numeric/rem sizes still work
    const validRem = renderToString(h(NcIcon, { name: 'plus', size: '1.5rem' }));
    assert.ok(validRem.includes('width:1.5rem;height:1.5rem'));
  });

  it('NcButton as="a" disabled/loading omits href, sets tabindex="-1" and aria-disabled="true"', () => {
    const disabledAnchor = renderToString(
      h(NcButton, { as: 'a', href: 'https://example.com', disabled: true }, 'Blocked'),
    );
    assert.ok(disabledAnchor.includes('<a '));
    assert.ok(!disabledAnchor.includes('href='));
    assert.ok(disabledAnchor.includes('tabindex="-1"'));
    assert.ok(disabledAnchor.includes('aria-disabled="true"'));

    const loadingAnchor = renderToString(
      h(NcButton, { as: 'a', href: '/orders', loading: true }, 'Loading'),
    );
    assert.ok(!loadingAnchor.includes('href='));
    assert.ok(loadingAnchor.includes('tabindex="-1"'));
    assert.ok(loadingAnchor.includes('aria-disabled="true"'));
    assert.ok(loadingAnchor.includes('aria-busy="true"'));

    const enabledAnchor = renderToString(
      h(NcButton, { as: 'a', href: '/orders' }, 'Orders'),
    );
    assert.ok(enabledAnchor.includes('href="/orders"'));
    assert.ok(!enabledAnchor.includes('tabindex="-1"'));
    assert.ok(!enabledAnchor.includes('aria-disabled'));
  });

  it('NcChip passes the click event argument to onClose(e)', () => {
    const doc = new MockDocument();
    const container = doc.createElement('div');
    let receivedEvent = null;
    render(
      h(NcChip, { closeable: true, onClose: (e) => { receivedEvent = e; } }, 'Tag'),
      container,
    );
    container.querySelector('.nc-chip-close').dispatchEvent('click');
    assert.ok(receivedEvent && receivedEvent.type === 'click');
  });

  it('NcSpinner respects label prop for aria-label and renders VNode message without stringifying', () => {
    const ssr = renderToString(
      h(NcSpinner, { label: 'Fetching orders', message: h('strong', null, 'Please wait') }),
    );
    assert.ok(ssr.includes('aria-label="Fetching orders"'));
    assert.ok(!ssr.includes(' label="'));
    assert.ok(!ssr.includes('[object Object]'));
    assert.ok(ssr.includes('<span class="nc-spinner-message"><strong>Please wait</strong></span>'));

    const vnodeOnly = renderToString(h(NcSpinner, { message: h('em', null, 'Working') }));
    assert.ok(vnodeOnly.includes('aria-label="Loading"'));
    assert.ok(!vnodeOnly.includes('[object Object]'));
    assert.ok(vnodeOnly.includes('<em>Working</em>'));
  });

  it('NcProgressBar renders linear showValue without label and avoids [object Object] aria-label for VNode label', () => {
    const noLabel = renderToString(h(NcProgressBar, { value: 64, showValue: true }));
    assert.ok(noLabel.includes('class="nc-progress-bar-label"'));
    assert.ok(noLabel.includes('64%'));

    const vnodeLabel = renderToString(
      h(NcProgressBar, { value: 50, label: h('strong', null, 'Upload') }),
    );
    assert.ok(!vnodeLabel.includes('[object Object]'));
    assert.ok(!vnodeLabel.includes('aria-label='));
    assert.ok(vnodeLabel.includes('<strong>Upload</strong>'));
  });

  it('NcButton & NcNavbarBrand enforce tag allowlist on `as` prop', () => {
    const badBtn = renderToString(h(NcButton, { as: 'script' }, 'Safe'));
    assert.ok(badBtn.startsWith('<button '), `Expected fallback <button>, got: ${badBtn}`);
    assert.ok(!badBtn.includes('<script'));

    const badBtnWithHref = renderToString(h(NcButton, { as: 'img', href: '/home' }, 'Link'));
    assert.ok(badBtnWithHref.startsWith('<a '), `Expected fallback <a> when href provided, got: ${badBtnWithHref}`);

    const badBrand = renderToString(h(NcNavbarBrand, { as: 'script' }, 'Nulweld'));
    assert.ok(badBrand.startsWith('<div '), `Expected fallback <div>, got: ${badBrand}`);
    assert.ok(!badBrand.includes('<script'));

    const spanBrand = renderToString(h(NcNavbarBrand, { as: 'span' }, 'Nulweld'));
    assert.ok(spanBrand.startsWith('<span '));
  });

  it('NcIcon sets role="img" and omits aria-hidden for aria-label / aria-labelledby, and NcBadge unwraps Signal status', () => {
    const decorative = renderToString(h(NcIcon, { name: 'info' }));
    assert.ok(decorative.includes('aria-hidden="true"'));
    assert.ok(!decorative.includes('role="img"'));

    const labeled = renderToString(h(NcIcon, { name: 'alert-circle', 'aria-label': 'Error status' }));
    assert.ok(labeled.includes('role="img"'));
    assert.ok(!labeled.includes('<nc-icon[^>]*aria-hidden'));
    assert.doesNotMatch(labeled, /<nc-icon\b[^>]*aria-hidden="true"/);

    const labelledBy = renderToString(h(NcIcon, { name: 'alert-circle', 'aria-labelledby': 'err-heading' }));
    assert.ok(labelledBy.includes('role="img"'));
    assert.doesNotMatch(labelledBy, /<nc-icon\b[^>]*aria-hidden="true"/);

    const statusSig = signal('danger');
    const badgeSsr = renderToString(h(NcBadge, { status: statusSig }, 'Critical'));
    assert.ok(badgeSsr.includes('nc-badge-danger'));
  });

  it('NcChip keyboard handler does not hijack Enter/Space on .nc-chip-close or nested elements (M-42)', () => {
    const doc = new MockDocument();
    const container = doc.createElement('div');
    let clicks = 0;

    render(
      h(
        NcChip,
        {
          closeable: true,
          onClick: () => {
            clicks++;
          },
          onClose: () => {},
        },
        'Filter',
      ),
      container,
    );

    const chip = container.querySelector('.nc-chip');
    const closeBtn = container.querySelector('.nc-chip-close');
    const closeIcon = closeBtn.querySelector('nc-icon');
    assert.ok(chip && closeBtn && closeIcon);

    // Enter & Space on .nc-chip-close (and its child icon) must NOT preventDefault or fire chip onClick
    const closeEnterNotPrevented = closeBtn.dispatchEvent({ type: 'keydown', key: 'Enter' });
    const closeSpaceNotPrevented = closeBtn.dispatchEvent({ type: 'keydown', key: ' ' });
    const iconEnterNotPrevented = closeIcon.dispatchEvent({ type: 'keydown', key: 'Enter' });
    assert.equal(closeEnterNotPrevented, true, 'Enter on .nc-chip-close must not be preventDefault()ed');
    assert.equal(closeSpaceNotPrevented, true, 'Space on .nc-chip-close must not be preventDefault()ed');
    assert.equal(iconEnterNotPrevented, true, 'Enter on nested icon inside .nc-chip-close must not be preventDefault()ed');
    assert.equal(clicks, 0, 'Keydown on .nc-chip-close must not invoke chip onClick');

    // Enter & Space directly on .nc-chip itself STILL invoke onClick and preventDefault
    const chipEnterNotPrevented = chip.dispatchEvent({ type: 'keydown', key: 'Enter' });
    const chipSpaceNotPrevented = chip.dispatchEvent({ type: 'keydown', key: ' ' });
    assert.equal(chipEnterNotPrevented, false);
    assert.equal(chipSpaceNotPrevented, false);
    assert.equal(clicks, 2);
  });

  it('NcAlert uses role="status" for info/success, role="alert" for warning/danger, and honors explicit role override without duplication (L-14)', () => {
    const defaultSsr = renderToString(h(NcAlert, null, 'Default info'));
    assert.match(defaultSsr, /<nc-alert><div class="nc-alert nc-alert-info nc-alert-subtle" role="status">/);

    const infoSsr = renderToString(h(NcAlert, { status: 'info' }, 'Heads up'));
    assert.match(infoSsr, /<nc-alert><div class="nc-alert nc-alert-info nc-alert-subtle" role="status">/);

    const successSsr = renderToString(h(NcAlert, { status: 'success' }, 'Saved'));
    assert.match(successSsr, /<nc-alert><div class="nc-alert nc-alert-success nc-alert-subtle" role="status">/);

    const warningSsr = renderToString(h(NcAlert, { status: 'warning' }, 'Watch out'));
    assert.match(warningSsr, /<nc-alert><div class="nc-alert nc-alert-warning nc-alert-subtle" role="alert">/);

    const dangerSsr = renderToString(h(NcAlert, { status: 'danger' }, 'Failed'));
    assert.match(dangerSsr, /<nc-alert><div class="nc-alert nc-alert-danger nc-alert-subtle" role="alert">/);

    // Explicit role override is applied to inner .nc-alert only (no duplicate role on outer <nc-alert>)
    const overrideInfoSsr = renderToString(h(NcAlert, { status: 'info', role: 'alert' }, 'Urgent info'));
    assert.match(overrideInfoSsr, /<nc-alert><div class="nc-alert nc-alert-info nc-alert-subtle" role="alert">/);
    assert.doesNotMatch(overrideInfoSsr, /<nc-alert\b[^>]*role=/);

    const overrideDangerSsr = renderToString(h(NcAlert, { status: 'danger', role: 'status' }, 'Polite error'));
    assert.match(overrideDangerSsr, /<nc-alert><div class="nc-alert nc-alert-danger nc-alert-subtle" role="status">/);
    assert.doesNotMatch(overrideDangerSsr, /<nc-alert\b[^>]*role=/);
  });
});
