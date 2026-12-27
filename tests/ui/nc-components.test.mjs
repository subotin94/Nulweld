import test from 'node:test';
import assert from 'node:assert/strict';

import { h, signal, render, renderToString } from '../../packages/core/index.js';
import {
  NcDrawer,
  NcBreadcrumb,
  NcPopover,
  NcSkeleton,
  NcAvatar,
  NcAvatarGroup,
  extractInitials,
  NcStepper,
  NcDivider,
  NcEmptyState,
  RcButton,
} from '../../packages/ui/index.js';
import { withMockDOM } from './_mock-dom.mjs';

test('NcDrawer: SSR renders open dialog with placement/size classes and handles Escape, backdrop, and close button', async () => {
  const closedHtml = renderToString(h(NcDrawer, { open: false, title: 'Hidden' }, 'Body'));
  assert.equal(closedHtml, '');

  const openHtml = renderToString(
    h(
      NcDrawer,
      { open: true, placement: 'left', size: 'lg', title: 'Filters', subtitle: 'Refine query', footer: h('span', null, 'Done') },
      'Drawer content',
    ),
  );
  assert.ok(openHtml.includes('<dialog'));
  assert.ok(openHtml.includes('nc-drawer-left'));
  assert.ok(openHtml.includes('nc-drawer-lg'));
  assert.ok(openHtml.includes('aria-modal="true"'));
  assert.ok(openHtml.includes('<nc-drawer'));
  assert.ok(openHtml.includes('Filters'));
  assert.ok(openHtml.includes('Drawer content'));

  await withMockDOM(async ({ document }) => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const isOpen = signal(true);
    let closeCalls = 0;

    render(
      h(() =>
        h(
          NcDrawer,
          {
            open: isOpen,
            title: 'Inspector',
            onClose: () => {
              closeCalls++;
              isOpen.value = false;
            },
          },
          h('p', null, 'Inspecting route'),
        ),
      ),
      host,
    );

    const dialog = host.querySelector('dialog.nc-drawer-native');
    assert.ok(dialog, 'NcDrawer should mount <dialog.nc-drawer-native>');

    // Escape triggers cancel -> onClose
    dialog.dispatchEvent({ type: 'cancel', preventDefault() {} });
    assert.equal(closeCalls, 1);
    assert.equal(host.querySelector('dialog.nc-drawer-native'), null);

    // Reopen and verify close button & backdrop click
    isOpen.value = true;
    const dialog2 = host.querySelector('dialog.nc-drawer-native');
    assert.ok(dialog2);
    const closeBtn = dialog2.querySelector('.nc-drawer-close-btn');
    assert.ok(closeBtn);
    closeBtn.dispatchEvent({ type: 'click' });
    assert.equal(closeCalls, 2);

    // Reopen and test backdrop click (mousedown + click on dialog element itself)
    isOpen.value = true;
    const dialog3 = host.querySelector('dialog.nc-drawer-native');
    dialog3.dispatchEvent({ type: 'mousedown', target: dialog3, currentTarget: dialog3 });
    dialog3.dispatchEvent({ type: 'click', target: dialog3, currentTarget: dialog3 });
    assert.equal(closeCalls, 3);

    render(null, host);
  });
});

test('NcBreadcrumb: SSR, aria-current, URL sanitization, maxItems collapse & expand, and navigation callback', async () => {
  const items = [
    { label: 'Home', href: '/', icon: 'home' },
    { label: 'Workspace', href: '/ws' },
    { label: 'XSS Attempt', href: 'javascript:alert(1)' },
    { label: 'Orders', href: '/ws/orders' },
    { label: 'ORD-42' },
  ];

  const html = renderToString(h(NcBreadcrumb, { items, maxItems: 3, separator: 'chevron' }));
  assert.ok(html.includes('<nc-breadcrumb'));
  assert.ok(html.includes('aria-label="Breadcrumb"'));
  assert.ok(html.includes('aria-current="page"'));
  assert.ok(html.includes('nc-breadcrumb-ellipsis'));
  assert.equal(html.includes('javascript:'), false, 'NcBreadcrumb must block javascript: hrefs');

  await withMockDOM(async ({ document }) => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const navigated = [];

    render(
      h(NcBreadcrumb, {
        items,
        maxItems: 3,
        onNavigate: (item, idx) => navigated.push({ label: item.label, idx }),
      }),
      host,
    );

    const ellipsis = host.querySelector('.nc-breadcrumb-ellipsis');
    assert.ok(ellipsis, 'Collapsed breadcrumb should render ellipsis button');
    ellipsis.dispatchEvent({ type: 'click' });
    assert.equal(host.querySelector('.nc-breadcrumb-ellipsis'), null, 'Clicking ellipsis must expand all items');

    const links = host.querySelectorAll('a.nc-breadcrumb-link');
    assert.ok(links.length >= 2);
    // Unsafe javascript: href must not become an unsafe link
    for (const a of links) {
      assert.doesNotMatch(a.getAttribute('href') || '', /^javascript:/i);
    }
    links[0].dispatchEvent({ type: 'click', preventDefault() {} });
    assert.deepEqual(navigated, [{ label: 'Home', idx: 0 }]);

    render(null, host);
  });
});

test('NcPopover: uncontrolled/controlled open, outside-click & Escape close, and SSR rendering', async () => {
  const ssrHtml = renderToString(
    h(NcPopover, {
      defaultOpen: true,
      title: 'Quick Info',
      placement: 'top',
      trigger: h(RcButton, { size: 'sm' }, 'Info'),
      content: 'Anchored body',
    }),
  );
  assert.ok(ssrHtml.includes('<nc-popover'));
  assert.ok(ssrHtml.includes('nc-popover-panel'));
  assert.ok(ssrHtml.includes('nc-popover-placement-top'));
  assert.ok(ssrHtml.includes('Quick Info'));
  assert.ok(ssrHtml.includes('Anchored body'));

  await withMockDOM(async ({ document }) => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const events = [];

    render(
      h(NcPopover, {
        title: 'Filter Options',
        trigger: h('button', { type: 'button', class: 'pop-trig' }, 'Toggle'),
        content: ({ close }) =>
          h('button', { type: 'button', class: 'pop-close', onClick: close }, 'Done'),
        onOpenChange: (v) => events.push(v),
      }),
      host,
    );

    const trig = host.querySelector('.pop-trig');
    assert.equal(host.querySelector('.nc-popover-panel'), null);
    assert.equal(trig.getAttribute('aria-expanded'), 'false');

    trig.dispatchEvent({ type: 'click' });
    assert.ok(host.querySelector('.nc-popover-panel'), 'Click should open popover');
    assert.equal(trig.getAttribute('aria-expanded'), 'true');

    // Escape closes popover
    document.dispatchEvent({ type: 'keydown', key: 'Escape' });
    assert.equal(host.querySelector('.nc-popover-panel'), null);

    // Reopen and close via render-prop close()
    trig.dispatchEvent({ type: 'click' });
    const doneBtn = host.querySelector('.pop-close');
    assert.ok(doneBtn);
    doneBtn.dispatchEvent({ type: 'click' });
    assert.equal(host.querySelector('.nc-popover-panel'), null);

    // Reopen and close via outside mousedown
    trig.dispatchEvent({ type: 'click' });
    assert.ok(host.querySelector('.nc-popover-panel'));
    const outsideEl = document.createElement('div');
    document.body.appendChild(outsideEl);
    document.dispatchEvent({ type: 'mousedown', target: outsideEl });
    assert.equal(host.querySelector('.nc-popover-panel'), null);
    assert.deepEqual(events, [true, false, true, false, true, false]);

    render(null, host);
  });
});

test('NcSkeleton: text lines, circle, rect, card preset, safe CSS dimensions, and loading=false passthrough', () => {
  const textHtml = renderToString(h(NcSkeleton, { variant: 'text', lines: 3, width: '240px' }));
  assert.ok(textHtml.includes('<nc-skeleton'));
  assert.ok(textHtml.includes('aria-busy="true"'));
  assert.ok(textHtml.includes('nc-skeleton-text-short'));

  const cardHtml = renderToString(h(NcSkeleton, { variant: 'card', lines: 2 }));
  assert.ok(cardHtml.includes('nc-skeleton-card'));
  assert.ok(cardHtml.includes('nc-skeleton-circle'));

  // Unsafe CSS width must be rejected
  const unsafeHtml = renderToString(h(NcSkeleton, { variant: 'rect', width: '100px; background:url(javascript:1)' }));
  assert.equal(unsafeHtml.includes('javascript:'), false);

  // loading={false} renders real content
  const loadedHtml = renderToString(h(NcSkeleton, { loading: false }, h('span', null, 'Real Content')));
  assert.equal(loadedHtml, '<span>Real Content</span>');
});

test('NcAvatar & NcAvatarGroup: initials derivation, presence dot, image error fallback, and +N overflow', async () => {
  assert.equal(extractInitials('Ada Lovelace'), 'AL');
  assert.equal(extractInitials('Nulweld'), 'NU');
  assert.equal(extractInitials(''), '');

  const groupHtml = renderToString(
    h(NcAvatarGroup, {
      max: 2,
      size: 'sm',
      items: [
        { name: 'Ada Lovelace', status: 'primary', presence: 'online' },
        { name: 'Grace Hopper', status: 'success' },
        { name: 'Alan Turing', status: 'info' },
        { name: 'Linus Torvalds', status: 'warning' },
      ],
    }),
  );
  assert.ok(groupHtml.includes('<nc-avatar-group'));
  assert.ok(groupHtml.includes('>AL<'));
  assert.ok(groupHtml.includes('>GH<'));
  assert.ok(groupHtml.includes('+2'));
  assert.ok(groupHtml.includes('nc-avatar-presence-online'));

  await withMockDOM(async ({ document }) => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const srcSig = signal('https://example.invalid/broken.png');

    render(
      h(() => h(NcAvatar, { name: 'Ada Lovelace', src: srcSig })),
      host,
    );

    const img = host.querySelector('img.nc-avatar-img');
    assert.ok(img, 'Should render img initially');
    img.dispatchEvent({ type: 'error' });
    assert.equal(host.querySelector('img.nc-avatar-img'), null, 'Broken image should fall back to initials');
    assert.ok(host.textContent.includes('AL'));

    render(null, host);
  });
});

test('NcStepper: horizontal/vertical orientation, linear/clickable transitions, keyboard nav & error status', async () => {
  const steps = [
    { id: 's1', title: 'Account', description: 'Credentials' },
    { id: 's2', title: 'Workspace', description: 'Pick preset' },
    { id: 's3', title: 'Deploy', description: 'Launch' },
  ];

  const ssrHtml = renderToString(h(NcStepper, { steps, activeStep: 1, orientation: 'vertical' }));
  assert.ok(ssrHtml.includes('<nc-stepper'));
  assert.ok(ssrHtml.includes('nc-stepper-vertical'));
  assert.ok(ssrHtml.includes('nc-step-completed'));
  assert.ok(ssrHtml.includes('nc-step-active'));
  assert.ok(ssrHtml.includes('aria-current="step"'));

  await withMockDOM(async ({ document }) => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const visited = [];

    render(
      h(NcStepper, {
        steps,
        defaultActiveStep: 0,
        clickable: true,
        linear: true,
        onStepChange: (idx) => visited.push(idx),
      }),
      host,
    );

    // In linear mode at step 0, step 1 is clickable while step 2 is not yet clickable
    let buttons = host.querySelectorAll('button.nc-step-trigger');
    assert.equal(buttons.length, 2, 'Linear stepper at step 0 enables step 0 and step 1 only');

    // ArrowRight on step 0 advances to step 1
    buttons[0].dispatchEvent({ type: 'keydown', key: 'ArrowRight', preventDefault() {} });
    assert.deepEqual(visited, [1]);

    // Now step 2 becomes reachable
    buttons = host.querySelectorAll('button.nc-step-trigger');
    assert.equal(buttons.length, 3);
    buttons[2].dispatchEvent({ type: 'click' });
    assert.deepEqual(visited, [1, 2]);

    render(null, host);
  });
});

test('NcDivider & NcEmptyState: SSR structure, orientation, label alignment, and CTA slots', () => {
  const divH = renderToString(h(NcDivider, { label: 'OR', variant: 'dashed', labelAlign: 'start' }));
  assert.ok(divH.includes('<nc-divider'));
  assert.ok(divH.includes('role="separator"'));
  assert.ok(divH.includes('aria-orientation="horizontal"'));
  assert.ok(divH.includes('nc-divider-dashed'));
  assert.ok(divH.includes('nc-divider-label-start'));
  assert.ok(divH.includes('OR'));

  const divV = renderToString(h(NcDivider, { orientation: 'vertical', spacing: 'sm' }));
  assert.ok(divV.includes('aria-orientation="vertical"'));
  assert.ok(divV.includes('nc-divider-vertical'));

  const emptyHtml = renderToString(
    h(
      NcEmptyState,
      {
        icon: 'database',
        status: 'primary',
        title: 'No migrations yet',
        description: 'Run nulweld db:generate to scaffold your first migration.',
        compact: true,
      },
      h(RcButton, { size: 'sm' }, 'Create Migration'),
    ),
  );
  assert.ok(emptyHtml.includes('<nc-empty-state'));
  assert.ok(emptyHtml.includes('nc-empty-state-primary'));
  assert.ok(emptyHtml.includes('nc-empty-state-compact'));
  assert.ok(emptyHtml.includes('No migrations yet'));
  assert.ok(emptyHtml.includes('Create Migration'));

  // Regression: conditional falsy JSX children must not render empty label/action containers
  const emptyDivider = renderToString(h(NcDivider, null, false, null, undefined));
  assert.equal(emptyDivider.includes('nc-divider-label'), false);
  const emptyActions = renderToString(h(NcEmptyState, { title: 'Empty' }, false, null));
  assert.equal(emptyActions.includes('nc-empty-state-actions'), false);
});

test('Nc* audit regressions: Popover top placement/hover focus/disabled reset, Stepper DOM focus move, Skeleton block host, Avatar Signal recovery & URL guard, Breadcrumb obfuscated href & re-collapse', async () => {
  // 1. NcSkeleton block host class on single-line text & rect + string style preservation
  const singleTextSkel = renderToString(h(NcSkeleton, { variant: 'text', style: 'margin-top: 12px' }));
  assert.ok(singleTextSkel.includes('nc-skeleton-block-host'));
  assert.match(singleTextSkel, /margin-top:\s*12px/);
  const cardTextSkel = renderToString(h(NcSkeleton, { variant: 'card', style: 'margin-top: 12px' }));
  assert.ok(cardTextSkel.includes('nc-skeleton-block-host'));
  assert.match(cardTextSkel, /margin-top:\s*12px/);
  const circleSkel = renderToString(h(NcSkeleton, { variant: 'circle' }));
  assert.equal(circleSkel.includes('nc-skeleton-block-host'), false);

  // 2. NcAvatar blocks unsafe URLs (falls back to initials instead of broken <img>) & NcAvatarGroup skips null items + falsy children
  const unsafeAvatar = renderToString(h(NcAvatar, { name: 'Ada Lovelace', src: 'data:image/svg+xml,<svg/>' }));
  assert.equal(unsafeAvatar.includes('<img'), false);
  assert.ok(unsafeAvatar.includes('>AL<'));

  const nullSafeGroup = renderToString(
    h(NcAvatarGroup, { max: 2, items: [null, { name: 'Ada Lovelace' }, undefined, { name: 'Grace Hopper' }] }),
  );
  assert.ok(nullSafeGroup.includes('>AL<'));
  assert.ok(nullSafeGroup.includes('>GH<'));
  assert.equal(nullSafeGroup.includes('+'), false);

  const falsyChildGroup = renderToString(
    h(NcAvatarGroup, { max: 2 }, false, h(NcAvatar, { name: 'Ada Lovelace' }), h(NcAvatar, { name: 'Grace Hopper' })),
  );
  assert.equal(falsyChildGroup.includes('+1'), false);

  // 3. NcBreadcrumb rejects control-char obfuscated javascript: URLs
  const obfCrumb = renderToString(
    h(NcBreadcrumb, { items: [{ label: 'Bad', href: 'java\tscript:alert(1)' }, { label: 'Leaf' }] }),
  );
  assert.equal(obfCrumb.includes('<a '), false);

  await withMockDOM(async ({ document }) => {
    const prevWin = globalThis.window;
    globalThis.window = /** @type {any} */ ({
      innerHeight: 800,
      innerWidth: 1280,
      addEventListener() {},
      removeEventListener() {},
    });
    try {
      // 4. NcAvatar recovers when Signal src changes after an error
      const avHost = document.createElement('div');
      document.body.appendChild(avHost);
      const srcSig = signal('https://example.invalid/broken.png');
      render(h(() => h(NcAvatar, { name: 'Ada Lovelace', src: srcSig })), avHost);
      avHost.querySelector('img.nc-avatar-img').dispatchEvent({ type: 'error' });
      assert.equal(avHost.querySelector('img.nc-avatar-img'), null);
      srcSig.value = 'https://example.invalid/recovered.png';
      assert.ok(avHost.querySelector('img.nc-avatar-img'), 'NcAvatar must recover when Signal src updates');
      render(null, avHost);

      // 5. NcStepper moves DOM focus across consecutive ArrowRight presses (0 -> 1 -> 2)
      const stHost = document.createElement('div');
      document.body.appendChild(stHost);
      const steps = [{ title: 'A' }, { title: 'B' }, { title: 'C' }];
      const visited = [];
      render(h(NcStepper, { steps, defaultActiveStep: 0, clickable: true, onStepChange: (i) => visited.push(i) }), stHost);
      const btn0 = stHost.querySelector('button[data-step-index="0"]');
      btn0.focus();
      document.activeElement.dispatchEvent({ type: 'keydown', key: 'ArrowRight', preventDefault() {} });
      assert.equal(document.activeElement.getAttribute('data-step-index'), '1');
      document.activeElement.dispatchEvent({ type: 'keydown', key: 'ArrowRight', preventDefault() {} });
      assert.equal(document.activeElement.getAttribute('data-step-index'), '2');
      assert.deepEqual(visited, [1, 2]);
      render(null, stHost);

      // 6. NcPopover placement="top" positions above trigger, hover responds to focusin/focusout, disabled resets open state
      const popHost = document.createElement('div');
      document.body.appendChild(popHost);
      const disabledSig = signal(false);
      render(
        h(() =>
          h(NcPopover, {
            placement: 'top',
            disabled: disabledSig,
            trigger: h('button', { type: 'button', class: 'top-trig' }, 'Open'),
            content: 'Above content',
          }),
        ),
        popHost,
      );
      const ncPop = popHost.querySelector('nc-popover');
      ncPop.getBoundingClientRect = () => ({ top: 350, bottom: 390, left: 400, right: 480, width: 80, height: 40 });
      popHost.querySelector('.top-trig').dispatchEvent({ type: 'click' });
      const panel = popHost.querySelector('.nc-popover-panel');
      assert.ok(panel);
      assert.equal(panel.style.getPropertyValue('top'), 'auto', 'placement="top" must anchor above trigger (top: auto)');
      assert.equal(panel.style.getPropertyValue('bottom'), '454px', 'placement="top" must set bottom above rect.top');
      // Toggle disabled true -> false must not reopen stale panel
      disabledSig.value = true;
      assert.equal(popHost.querySelector('.nc-popover-panel'), null);
      disabledSig.value = false;
      assert.equal(popHost.querySelector('.nc-popover-panel'), null, 'Re-enabling popover must not reopen stale state');
      render(null, popHost);

      // Hover popover opens on focusin and closes on focusout
      const hovHost = document.createElement('div');
      document.body.appendChild(hovHost);
      render(
        h(NcPopover, {
          triggerMode: 'hover',
          trigger: h('button', { type: 'button', class: 'hov-trig' }, 'Focus me'),
          content: 'Keyboard accessible hover popover',
        }),
        hovHost,
      );
      const hovPop = hovHost.querySelector('nc-popover');
      hovPop.dispatchEvent({ type: 'focusin' });
      assert.ok(hovHost.querySelector('.nc-popover-panel'), 'Hover popover must open on keyboard focusin');
      hovPop.dispatchEvent({ type: 'focusout', relatedTarget: null });
      assert.equal(hovHost.querySelector('.nc-popover-panel'), null, 'Hover popover must close on focusout');
      render(null, hovHost);

      // 7. NcBreadcrumb re-collapses when maxItems changes back
      const bcHost = document.createElement('div');
      document.body.appendChild(bcHost);
      const maxSig = signal(3);
      const trail = [{ label: '1', href: '/1' }, { label: '2', href: '/2' }, { label: '3', href: '/3' }, { label: '4' }];
      render(h(() => h(NcBreadcrumb, { items: trail, maxItems: maxSig.value })), bcHost);
      bcHost.querySelector('.nc-breadcrumb-ellipsis').dispatchEvent({ type: 'click' });
      assert.equal(bcHost.querySelector('.nc-breadcrumb-ellipsis'), null);
      maxSig.value = 0;
      maxSig.value = 3;
      assert.ok(bcHost.querySelector('.nc-breadcrumb-ellipsis'), 'Re-enabling maxItems must re-collapse trail');
      render(null, bcHost);
    } finally {
      if (prevWin === undefined) delete globalThis.window;
      else globalThis.window = prevWin;
    }
  });
});
