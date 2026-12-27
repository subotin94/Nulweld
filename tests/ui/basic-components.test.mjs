import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { h, render, renderToString, signal, createApp } from '../../packages/core/index.js';
import { nulweldUI } from '../../packages/ui/services.js';
import {
  RcLayout,
  RcNavbar,
  RcNavbarBrand,
  RcNavbarSpacer,
  RcNavbarActions,
  RcNavbarRow,
  RcButton,
  RcBadge,
  RcCard,
  RcAlert,
  RcChip,
  RcSpinner,
  RcProgressBar,
  getProductionProgressStatus,
  RcIcon,
  RC_ICON_NAMES,
  RcTooltip,
} from '../../packages/ui/basic-components.js';
import { MockDocument } from './_mock-dom.mjs';

describe('resolve-ui/basic-components — 1:1 Resolve Components DOM & interaction', () => {
  it('RcButton renders <button rcButton> with exact variant/status/size/iconOnly/loading classes and blocks clicks when loading or disabled', () => {
    const ssr = renderToString(
      h(RcButton, { variant: 'outline', status: 'danger', size: 'lg', loading: true }, 'Deleting'),
    );
    assert.ok(ssr.includes('<button'));
    assert.ok(ssr.includes('rcButton'));
    assert.ok(ssr.includes('rc-button rc-button-outline rc-button-danger rc-button-lg rc-button-loading'));
    assert.ok(ssr.includes('<span class="rc-button-spinner" aria-hidden="true"></span>'));
    assert.ok(ssr.includes('aria-busy="true"'));
    assert.ok(ssr.includes('disabled'));

    const doc = new MockDocument();
    const container = doc.createElement('div');
    let clicks = 0;

    render(h(RcButton, { iconOnly: true, onClick: () => { clicks++; } }, h(RcIcon, { name: 'plus' })), container);
    const btn = container.querySelector('button');
    assert.equal(btn.hasAttribute('rcButton'), true);
    assert.ok(btn.getAttribute('class').includes('rc-button-icon-only'));
    btn.dispatchEvent('click');
    assert.equal(clicks, 1);

    // Disabled and loading both block clicks
    render(h(RcButton, { disabled: true, onClick: () => { clicks++; } }, 'Off'), container);
    container.querySelector('button').dispatchEvent('click');
    assert.equal(clicks, 1);

    render(h(RcButton, { loading: true, onClick: () => { clicks++; } }, 'Busy'), container);
    container.querySelector('button').dispatchEvent('click');
    assert.equal(clicks, 1);
  });

  it('RcBadge renders <rc-badge><span class="rc-badge rc-badge-<status> rc-badge-<size>"> including info/secondary/outline', () => {
    const ssr = renderToString(h(RcBadge, { status: 'success', size: 'sm' }, 'Active'));
    assert.equal(ssr, '<rc-badge><span class="rc-badge rc-badge-success rc-badge-sm">Active</span></rc-badge>');

    const infoSsr = renderToString(h(RcBadge, { status: 'info', variant: 'outline' }, 'Note'));
    assert.equal(infoSsr, '<rc-badge><span class="rc-badge rc-badge-info rc-badge-md rc-badge-outline">Note</span></rc-badge>');
  });

  it('RcCard renders <rc-card><div class="rc-card ..."> with real padded/bordered/shadow classes and friendly slots', () => {
    const ssr = renderToString(
      h(
        RcCard,
        {
          title: 'Orders',
          subtitle: 'Live summary',
          headerActions: h(RcBadge, { status: 'primary' }, '12'),
          footer: h('span', null, 'Updated now'),
          shadow: true,
          padding: true,
          bordered: true,
        },
        h('p', null, 'Body content'),
      ),
    );
    assert.ok(ssr.startsWith('<rc-card>'));
    assert.ok(ssr.includes('class="rc-card rc-card-padded rc-card-shadow rc-card-bordered"'));
    assert.ok(ssr.includes('rc-card-title'));
    assert.ok(ssr.includes('Orders'));
    assert.ok(ssr.includes('Live summary'));
    assert.ok(ssr.includes('Body content'));
    assert.ok(ssr.includes('Updated now'));
  });

  it('RcAlert renders <rc-alert><div class="rc-alert ..."> with status icon, title, action, and dismissible/closable support', () => {
    const ssr = renderToString(
      h(
        RcAlert,
        { status: 'warning', variant: 'filled', title: 'Attention', dismissible: true, action: 'Retry' },
        'Check required fields.',
      ),
    );
    assert.ok(ssr.startsWith('<rc-alert>'));
    assert.ok(ssr.includes('class="rc-alert rc-alert-warning rc-alert-filled" role="alert"'));
    assert.ok(ssr.includes('data-icon="alert-triangle"'));
    assert.ok(ssr.includes('<p class="rc-alert-title">Attention</p>'));
    assert.ok(ssr.includes('class="rc-alert-retry"'));
    assert.ok(ssr.includes('class="rc-alert-close"'));

    // Interaction: closable fires onClose; uncontrolled dismisses itself
    const doc = new MockDocument();
    const container = doc.createElement('div');
    let closed = 0;
    render(h(RcAlert, { closable: true, onClose: () => { closed++; } }, 'Msg'), container);
    container.querySelector('.rc-alert-close').dispatchEvent('click');
    assert.equal(closed, 1);

    render(h(RcAlert, { dismissible: true }, 'Auto-hide'), container);
    assert.ok(container.querySelector('rc-alert'));
    container.querySelector('.rc-alert-close').dispatchEvent('click');
    assert.equal(container.querySelector('rc-alert'), null);
  });

  it('RcChip renders <rc-chip> with status, size, icon, selected, clickable, and closeable behaviors', () => {
    const doc = new MockDocument();
    const container = doc.createElement('div');
    let clicks = 0;
    let closes = 0;

    render(
      h(
        RcChip,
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

    const chip = container.querySelector('.rc-chip');
    assert.ok(container.querySelector('rc-chip'));
    assert.ok(chip.getAttribute('class').includes('rc-chip rc-chip-primary rc-chip-sm rc-chip-selected rc-chip-clickable'));
    assert.equal(chip.getAttribute('role'), 'button');
    assert.equal(chip.getAttribute('aria-pressed'), 'true');
    assert.ok(chip.querySelector('.rc-chip-icon'));
    assert.equal(chip.querySelector('.rc-chip-label').textContent, 'Resolve');

    chip.dispatchEvent('click');
    assert.equal(clicks, 1);
    assert.equal(closes, 0);

    chip.querySelector('.rc-chip-close').dispatchEvent('click');
    assert.equal(closes, 1);
    assert.equal(clicks, 1); // close button does not fire chip onClick
  });

  it('RcSpinner renders <rc-spinner> with exact size/status classes, aria attributes, and optional message', () => {
    const ssr = renderToString(h(RcSpinner, { status: 'success', size: 'lg', message: 'Syncing...' }));
    assert.equal(
      ssr,
      '<rc-spinner role="status" aria-label="Syncing..." aria-live="polite" class="rc-spinner rc-spinner-lg rc-spinner-success"><span class="rc-spinner-icon" aria-hidden="true"></span><span class="rc-spinner-message">Syncing...</span></rc-spinner>',
    );
  });

  it('RcProgressBar renders both linear and circular <rc-progress-bar> variants plus getProductionProgressStatus', () => {
    const linear = renderToString(
      h(RcProgressBar, { value: 72, status: 'info', striped: true, label: 'Build' }),
    );
    assert.ok(linear.includes('<rc-progress-bar'));
    assert.ok(linear.includes('rc-progress-bar rc-progress-bar-info rc-progress-bar-striped'));
    assert.ok(linear.includes('aria-valuenow="72"'));
    assert.ok(linear.includes('class="rc-progress-bar-label"'));
    assert.ok(linear.includes('72%'));
    assert.ok(linear.includes('style="width:72%"'));

    const circular = renderToString(
      h(RcProgressBar, { value: 85, variant: 'circular', size: 'sm', status: 'success', label: 'QA' }),
    );
    assert.ok(circular.includes('rc-progress-bar-circular rc-progress-bar-circular-sm rc-progress-bar-success'));
    assert.ok(circular.includes('class="rc-progress-bar-ring"'));
    assert.ok(circular.includes('stroke-dashoffset:15'));
    assert.ok(circular.includes('<span class="rc-progress-bar-ring-text">85%</span>'));
    assert.ok(circular.includes('<span class="rc-progress-bar-circular-label">QA</span>'));

    assert.equal(getProductionProgressStatus(10), 'danger');
    assert.equal(getProductionProgressStatus(50), 'warning');
    assert.equal(getProductionProgressStatus(80), 'primary');
    assert.equal(getProductionProgressStatus(100), 'success');
  });

  it('RcIcon renders <rc-icon> with zero-dep inline SVG and supports all required icon names & statuses', () => {
    const required = [
      'plus', 'search', 'close', 'checkmark', 'alert-circle', 'info',
      'sun', 'moon', 'chevron-down', 'chevron-right', 'arrow-back',
      'layers', 'file-text', 'cube', 'settings', 'trash', 'edit',
    ];
    for (const name of required) {
      assert.ok(RC_ICON_NAMES.includes(name), `Missing built-in icon: ${name}`);
      const ssr = renderToString(h(RcIcon, { name, status: 'primary', size: 'sm' }));
      assert.ok(ssr.includes('<rc-icon'));
      assert.ok(ssr.includes('rc-icon rc-icon-primary'));
      assert.ok(ssr.includes('<svg'));
      assert.ok(ssr.includes('width:16px;height:16px'));
    }
  });

  it('RcTooltip shows and hides <span class="rc-tooltip-panel rc-tooltip-overlay rc-tooltip-overlay-<pos>"><span class="rc-tooltip-bubble"> on hover, focus, and Escape', () => {
    const doc = new MockDocument();
    const prevDoc = globalThis.document;
    globalThis.document = /** @type {any} */ (doc);
    const container = doc.createElement('div');
    doc.body.appendChild(container);
    try {
      render(
        h(RcTooltip, { text: 'Save changes', position: 'bottom' }, h('button', null, 'Save')),
        container,
      );

      const host = container.querySelector('.rc-tooltip-host');
      const triggerBtn = host.querySelector('button');
      assert.equal(container.querySelector('.rc-tooltip-overlay'), null);
      assert.equal(triggerBtn.getAttribute('aria-describedby'), null);

      host.dispatchEvent('mouseenter');
      const overlay = container.querySelector('.rc-tooltip-overlay');
      assert.ok(overlay);
      assert.equal(overlay.localName, 'span', 'tooltip overlay must use inline <span> inside <span class="rc-tooltip-host">');
      assert.equal(overlay.getAttribute('class'), 'rc-tooltip-panel rc-tooltip-overlay rc-tooltip-overlay-bottom');
      assert.equal(overlay.getAttribute('role'), 'tooltip');
      const bubble = overlay.querySelector('.rc-tooltip-bubble');
      assert.equal(bubble.localName, 'span');
      assert.equal(bubble.textContent, 'Save changes');
      assert.equal(triggerBtn.getAttribute('aria-describedby'), overlay.getAttribute('id'));

      // Escape dismisses hovered tooltip without moving pointer
      doc.dispatchEvent({ type: 'keydown', key: 'Escape' });
      assert.equal(container.querySelector('.rc-tooltip-overlay'), null);
      assert.equal(triggerBtn.getAttribute('aria-describedby'), null);

      host.dispatchEvent('focusin');
      assert.ok(container.querySelector('.rc-tooltip-bubble'));
      host.dispatchEvent({ type: 'keydown', key: 'Escape' });
      assert.equal(container.querySelector('.rc-tooltip-overlay'), null);

      host.dispatchEvent('focusin');
      assert.ok(container.querySelector('.rc-tooltip-bubble'));
      host.dispatchEvent('focusout');
      assert.equal(container.querySelector('.rc-tooltip-overlay'), null);

      // VNode text renders without "[object Object]"
      render(
        h(RcTooltip, { text: h('strong', null, 'Rich tip') }, h('button', null, 'Info')),
        container,
      );
      const host2 = container.querySelector('.rc-tooltip-host');
      host2.dispatchEvent('mouseenter');
      const richBubble = container.querySelector('.rc-tooltip-bubble');
      assert.ok(richBubble.querySelector('strong'));
      assert.equal(richBubble.textContent, 'Rich tip');
    } finally {
      render(null, container);
      globalThis.document = prevDoc;
    }
  });

  it('RcNavbar sub-components and RcLayout render real Resolve shell tags (<rc-layout>, <rc-navbar>, <rc-sidenav-container>, <rc-sidenav>, <rc-sidenav-content>)', () => {
    const navSsr = renderToString(
      h(
        RcNavbar,
        { color: 'primary', position: 'sticky' },
        h(RcNavbarRow, null,
          h(RcNavbarBrand, { href: '/' }, 'Resolve'),
          h(RcNavbarSpacer, null),
          h(RcNavbarActions, null, h(RcButton, { variant: 'ghost', size: 'sm' }, 'Login')),
        ),
      ),
    );
    assert.ok(navSsr.includes('<rc-navbar class="rc-navbar rc-navbar-color-primary rc-navbar-position-sticky">'));
    assert.ok(navSsr.includes('<rc-navbar-row class="rc-navbar-row">'));
    assert.ok(navSsr.includes('class="rc-navbar-brand"'));
    assert.ok(navSsr.includes('<rc-navbar-spacer class="rc-navbar-spacer"></rc-navbar-spacer>'));
    assert.ok(navSsr.includes('class="rc-navbar-actions"'));

    // RcLayout inside createApp with nulweldUI plugin renders full shell + dialog/toast hosts
    function Shell() {
      return h(
        RcLayout,
        {
          title: 'Nulweld',
          navbar: h('span', null, 'Actions'),
          sidebar: h('nav', null, 'Links'),
        },
        h('p', null, 'Main Page'),
      );
    }

    const app = createApp(Shell).use(nulweldUI({ stylesHref: null }));
    const layoutSsr = app.renderToString();
    assert.ok(layoutSsr.includes('<rc-layout class="rc-layout">'));
    assert.ok(layoutSsr.includes('<rc-navbar class="rc-navbar rc-navbar-color-default rc-navbar-position-sticky">'));
    assert.ok(layoutSsr.includes('<rc-sidenav-container class="rc-sidenav-container rc-layout-body">'));
    assert.ok(layoutSsr.includes('<rc-sidenav class="rc-sidenav rc-sidenav-mode-side rc-sidenav-start rc-sidenav-open"'));
    assert.ok(layoutSsr.includes('<div class="rc-sidenav-inner rc-layout-sidebar-inner"><nav>Links</nav></div>'));
    assert.ok(layoutSsr.includes('<rc-sidenav-content class="rc-sidenav-content rc-layout-main">'));
    assert.ok(layoutSsr.includes('<main class="rc-layout-content"><p>Main Page</p></main>'));
  });

  it('RcIcon rejects prototype keys (constructor/__proto__/toString) and CSS injection via size', () => {
    for (const badName of ['constructor', '__proto__', 'toString', 'hasOwnProperty']) {
      const ssr = renderToString(h(RcIcon, { name: badName }));
      assert.ok(ssr.includes('<rc-icon'), `Expected safe fallback render for name="${badName}"`);
      assert.ok(ssr.includes('<circle'), `Expected fallback dot SVG for name="${badName}"`);
    }

    // CSS declaration injection via `size` must be ignored for both string and object styles
    const injectedStr = renderToString(
      h(RcIcon, { name: 'plus', size: '16px;background:url(evil)', style: 'color:red' }),
    );
    assert.ok(!injectedStr.includes('background:url'), 'Injected CSS declaration must be stripped');
    assert.ok(injectedStr.includes('color:red'));

    const injectedObj = renderToString(
      h(RcIcon, { name: 'plus', size: 'constructor', style: { opacity: '0.5' } }),
    );
    assert.ok(!injectedObj.includes('constructor'));
    assert.ok(injectedObj.includes('opacity:0.5'));

    // Valid numeric/rem sizes still work
    const validRem = renderToString(h(RcIcon, { name: 'plus', size: '1.5rem' }));
    assert.ok(validRem.includes('width:1.5rem;height:1.5rem'));
  });

  it('RcButton as="a" disabled/loading omits href, sets tabindex="-1" and aria-disabled="true"', () => {
    const disabledAnchor = renderToString(
      h(RcButton, { as: 'a', href: 'https://example.com', disabled: true }, 'Blocked'),
    );
    assert.ok(disabledAnchor.includes('<a '));
    assert.ok(!disabledAnchor.includes('href='));
    assert.ok(disabledAnchor.includes('tabindex="-1"'));
    assert.ok(disabledAnchor.includes('aria-disabled="true"'));

    const loadingAnchor = renderToString(
      h(RcButton, { as: 'a', href: '/orders', loading: true }, 'Loading'),
    );
    assert.ok(!loadingAnchor.includes('href='));
    assert.ok(loadingAnchor.includes('tabindex="-1"'));
    assert.ok(loadingAnchor.includes('aria-disabled="true"'));
    assert.ok(loadingAnchor.includes('aria-busy="true"'));

    const enabledAnchor = renderToString(
      h(RcButton, { as: 'a', href: '/orders' }, 'Orders'),
    );
    assert.ok(enabledAnchor.includes('href="/orders"'));
    assert.ok(!enabledAnchor.includes('tabindex="-1"'));
    assert.ok(!enabledAnchor.includes('aria-disabled'));
  });

  it('RcChip passes the click event argument to onClose(e)', () => {
    const doc = new MockDocument();
    const container = doc.createElement('div');
    let receivedEvent = null;
    render(
      h(RcChip, { closeable: true, onClose: (e) => { receivedEvent = e; } }, 'Tag'),
      container,
    );
    container.querySelector('.rc-chip-close').dispatchEvent('click');
    assert.ok(receivedEvent && receivedEvent.type === 'click');
  });

  it('RcSpinner respects label prop for aria-label and renders VNode message without stringifying', () => {
    const ssr = renderToString(
      h(RcSpinner, { label: 'Fetching orders', message: h('strong', null, 'Please wait') }),
    );
    assert.ok(ssr.includes('aria-label="Fetching orders"'));
    assert.ok(!ssr.includes(' label="'));
    assert.ok(!ssr.includes('[object Object]'));
    assert.ok(ssr.includes('<span class="rc-spinner-message"><strong>Please wait</strong></span>'));

    const vnodeOnly = renderToString(h(RcSpinner, { message: h('em', null, 'Working') }));
    assert.ok(vnodeOnly.includes('aria-label="Loading"'));
    assert.ok(!vnodeOnly.includes('[object Object]'));
    assert.ok(vnodeOnly.includes('<em>Working</em>'));
  });

  it('RcProgressBar renders linear showValue without label and avoids [object Object] aria-label for VNode label', () => {
    const noLabel = renderToString(h(RcProgressBar, { value: 64, showValue: true }));
    assert.ok(noLabel.includes('class="rc-progress-bar-label"'));
    assert.ok(noLabel.includes('64%'));

    const vnodeLabel = renderToString(
      h(RcProgressBar, { value: 50, label: h('strong', null, 'Upload') }),
    );
    assert.ok(!vnodeLabel.includes('[object Object]'));
    assert.ok(!vnodeLabel.includes('aria-label='));
    assert.ok(vnodeLabel.includes('<strong>Upload</strong>'));
  });

  it('RcButton & RcNavbarBrand enforce tag allowlist on `as` prop', () => {
    const badBtn = renderToString(h(RcButton, { as: 'script' }, 'Safe'));
    assert.ok(badBtn.startsWith('<button '), `Expected fallback <button>, got: ${badBtn}`);
    assert.ok(!badBtn.includes('<script'));

    const badBtnWithHref = renderToString(h(RcButton, { as: 'img', href: '/home' }, 'Link'));
    assert.ok(badBtnWithHref.startsWith('<a '), `Expected fallback <a> when href provided, got: ${badBtnWithHref}`);

    const badBrand = renderToString(h(RcNavbarBrand, { as: 'script' }, 'Nulweld'));
    assert.ok(badBrand.startsWith('<div '), `Expected fallback <div>, got: ${badBrand}`);
    assert.ok(!badBrand.includes('<script'));

    const spanBrand = renderToString(h(RcNavbarBrand, { as: 'span' }, 'Nulweld'));
    assert.ok(spanBrand.startsWith('<span '));
  });

  it('RcIcon sets role="img" and omits aria-hidden for aria-label / aria-labelledby, and RcBadge unwraps Signal status', () => {
    const decorative = renderToString(h(RcIcon, { name: 'info' }));
    assert.ok(decorative.includes('aria-hidden="true"'));
    assert.ok(!decorative.includes('role="img"'));

    const labeled = renderToString(h(RcIcon, { name: 'alert-circle', 'aria-label': 'Error status' }));
    assert.ok(labeled.includes('role="img"'));
    assert.ok(!labeled.includes('<rc-icon[^>]*aria-hidden'));
    assert.doesNotMatch(labeled, /<rc-icon\b[^>]*aria-hidden="true"/);

    const labelledBy = renderToString(h(RcIcon, { name: 'alert-circle', 'aria-labelledby': 'err-heading' }));
    assert.ok(labelledBy.includes('role="img"'));
    assert.doesNotMatch(labelledBy, /<rc-icon\b[^>]*aria-hidden="true"/);

    const statusSig = signal('danger');
    const badgeSsr = renderToString(h(RcBadge, { status: statusSig }, 'Critical'));
    assert.ok(badgeSsr.includes('rc-badge-danger'));
  });

  it('RcChip keyboard handler does not hijack Enter/Space on .rc-chip-close or nested elements (M-42)', () => {
    const doc = new MockDocument();
    const container = doc.createElement('div');
    let clicks = 0;

    render(
      h(
        RcChip,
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

    const chip = container.querySelector('.rc-chip');
    const closeBtn = container.querySelector('.rc-chip-close');
    const closeIcon = closeBtn.querySelector('rc-icon');
    assert.ok(chip && closeBtn && closeIcon);

    // Enter & Space on .rc-chip-close (and its child icon) must NOT preventDefault or fire chip onClick
    const closeEnterNotPrevented = closeBtn.dispatchEvent({ type: 'keydown', key: 'Enter' });
    const closeSpaceNotPrevented = closeBtn.dispatchEvent({ type: 'keydown', key: ' ' });
    const iconEnterNotPrevented = closeIcon.dispatchEvent({ type: 'keydown', key: 'Enter' });
    assert.equal(closeEnterNotPrevented, true, 'Enter on .rc-chip-close must not be preventDefault()ed');
    assert.equal(closeSpaceNotPrevented, true, 'Space on .rc-chip-close must not be preventDefault()ed');
    assert.equal(iconEnterNotPrevented, true, 'Enter on nested icon inside .rc-chip-close must not be preventDefault()ed');
    assert.equal(clicks, 0, 'Keydown on .rc-chip-close must not invoke chip onClick');

    // Enter & Space directly on .rc-chip itself STILL invoke onClick and preventDefault
    const chipEnterNotPrevented = chip.dispatchEvent({ type: 'keydown', key: 'Enter' });
    const chipSpaceNotPrevented = chip.dispatchEvent({ type: 'keydown', key: ' ' });
    assert.equal(chipEnterNotPrevented, false);
    assert.equal(chipSpaceNotPrevented, false);
    assert.equal(clicks, 2);
  });
});
