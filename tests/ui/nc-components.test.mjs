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
  NcButton,
  NcToggle,
  NcLayout,
  NcAccordion,
  NcAccordionItem,
  NcProgressBar,
  NcCheckbox,
  NcSlider,
  NcDatepicker,
  NcAutocomplete,
  NcFileUpload,
  NcTabs,
  NcTree,
  createDialogService,
} from '../../packages/components/index.js';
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
      trigger: h(NcButton, { size: 'sm' }, 'Info'),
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
      h(NcButton, { size: 'sm' }, 'Create Migration'),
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

      // 8. NcPopover placement="left" clamps safely inside viewport (never x < 0)
      const leftPopHost = document.createElement('div');
      document.body.appendChild(leftPopHost);
      render(
        h(NcPopover, {
          placement: 'left',
          trigger: h('button', { type: 'button', class: 'left-trig' }, 'Left'),
          content: 'Clamped left popover',
        }),
        leftPopHost,
      );
      const leftNcPop = leftPopHost.querySelector('nc-popover');
      // Near left edge of 1280px viewport (left=60 < panel width 224)
      leftNcPop.getBoundingClientRect = () => ({ top: 200, bottom: 240, left: 60, right: 180, width: 120, height: 40 });
      leftPopHost.querySelector('.left-trig').dispatchEvent({ type: 'click' });
      const leftPanel = leftPopHost.querySelector('.nc-popover-panel');
      assert.ok(leftPanel, 'placement="left" popover must open');
      assert.ok(leftPanel.classList.contains('nc-popover-fixed'), 'placement="left" must use fixed viewport positioning');
      const computedLeft = Number.parseInt(leftPanel.style.getPropertyValue('left'), 10);
      assert.ok(computedLeft >= 8, `placement="left" must never clip off left edge (got left=${computedLeft}px)`);
      render(null, leftPopHost);

      // 9. M-19 regression: placement="left" with ample left room anchors via `right` with `left: auto`
      //    so popovers wider than 224px (e.g. 22rem / 352px) never overlap their own trigger.
      const leftRoomHost = document.createElement('div');
      document.body.appendChild(leftRoomHost);
      render(
        h(NcPopover, {
          placement: 'left',
          trigger: h('button', { type: 'button', class: 'left-room-trig' }, 'Anchor Left'),
          content: 'Wide popover content anchored strictly to the left of its trigger',
        }),
        leftRoomHost,
      );
      const leftRoomPop = leftRoomHost.querySelector('nc-popover');
      // 1280px viewport, trigger at x=600..720 -> spaceLeft=584 >= 224 -> placeLeft=true -> right = 1280 - 600 + 8 = 688px
      leftRoomPop.getBoundingClientRect = () => ({ top: 200, bottom: 240, left: 600, right: 720, width: 120, height: 40 });
      leftRoomHost.querySelector('.left-room-trig').dispatchEvent({ type: 'click' });
      const leftRoomPanel = leftRoomHost.querySelector('.nc-popover-panel');
      assert.ok(leftRoomPanel, 'placement="left" popover with room must open');
      assert.equal(
        leftRoomPanel.style.getPropertyValue('left'),
        'auto',
        'placement="left" with room must set left: auto so wide panels grow leftward instead of covering trigger',
      );
      assert.equal(
        leftRoomPanel.style.getPropertyValue('right'),
        '688px',
        'placement="left" with room must anchor right edge at viewportW - rect.left + gap (688px)',
      );
      render(null, leftRoomHost);
    } finally {
      if (prevWin === undefined) delete globalThis.window;
      else globalThis.window = prevWin;
    }
  });
});

test('UI workbench fixes: NcToggle aria-label, NcLayout embedded, NcAccordion multiple->single collapse, and dialog.confirm close flags', async () => {
  // 1. NcToggle derives aria-label from string label when not explicitly provided
  const toggleHtml = renderToString(h(NcToggle, { checked: true, label: 'closeOnEscape' }));
  assert.ok(toggleHtml.includes('aria-label="closeOnEscape"'));

  // 1b. NcProgressBar emits linear size class (sm/md/lg)
  const progSm = renderToString(h(NcProgressBar, { value: 50, variant: 'linear', size: 'sm' }));
  const progLg = renderToString(h(NcProgressBar, { value: 50, variant: 'linear', size: 'lg' }));
  assert.ok(progSm.includes('nc-progress-bar-sm'));
  assert.ok(progLg.includes('nc-progress-bar-lg'));

  // 2. NcLayout embedded mode renders <div class="nc-layout-content"> (no nested <main>) and skips duplicate hosts
  const embeddedHtml = renderToString(
    h(NcLayout, { embedded: true, sidebar: h('span', null, 'Nav'), navbar: h('span', null, 'Bar') }, h('p', null, 'Body')),
  );
  assert.equal(embeddedHtml.includes('<main'), false, 'Embedded NcLayout must not emit nested <main>');
  assert.equal(embeddedHtml.includes('<nc-toast-container'), false, 'Embedded NcLayout must not duplicate NcToastHost');
  assert.ok(embeddedHtml.includes('nc-layout-embedded'));

  // 3. dialog.confirm forwards closeOnBackdrop and closeOnEscape
  const dlgSvc = createDialogService();
  const confirmPromise = dlgSvc.confirm({
    title: 'Locked Confirm',
    message: 'Check flags',
    size: 'xl',
    closeOnBackdrop: false,
    closeOnEscape: false,
  });
  assert.equal(dlgSvc.dialogs.value.length, 1);
  assert.equal(dlgSvc.dialogs.value[0].size, 'xl');
  assert.equal(dlgSvc.dialogs.value[0].closeOnBackdrop, false);
  assert.equal(dlgSvc.dialogs.value[0].closeOnEscape, false);
  dlgSvc.dialogs.value[0].close(true);
  assert.equal(await confirmPromise, true);

  // 4. NcAccordion collapses extra open panels when multiple flips true -> false
  await withMockDOM(async ({ document }) => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const mult = signal(true);
    const items = [
      { id: 'a1', title: 'One', content: 'Body 1', expanded: true },
      { id: 'a2', title: 'Two', content: 'Body 2', expanded: true },
    ];
    render(h(() => h(NcAccordion, { items, multiple: mult.value })), host);
    const countExpanded = () =>
      host.querySelectorAll('button.nc-accordion-header').filter((b) => b.getAttribute('aria-expanded') === 'true').length;
    assert.equal(countExpanded(), 2, 'Multiple mode allows 2 panels open');
    mult.value = false;
    assert.equal(countExpanded(), 1, 'Switching multiple -> false must immediately trim to 1 open panel');
    render(null, host);
  });
});

test('M-31 regression: non-signal prop updates sync internal state across all 7 form/nav/tree components while preserving uncontrolled edits', async () => {
  await withMockDOM(async ({ document }) => {
    const prevWin = globalThis.window;
    globalThis.window = /** @type {any} */ ({
      innerHeight: 800,
      innerWidth: 1280,
      addEventListener() {},
      removeEventListener() {},
    });
    try {
      // 1. NcCheckbox: plain checked prop updates without onChange, preserves local toggle when prop unchanged
      {
        const host = document.createElement('div');
        document.body.appendChild(host);
        const checkedProp = signal(false);
        const unrelated = signal(0);
        render(
          h(() => h(NcCheckbox, { checked: checkedProp.value, label: `Box ${unrelated.value}` })),
          host,
        );
        const input = () => host.querySelector('input[type="checkbox"]');
        assert.equal(input().checked, false);

        // User toggles locally (uncontrolled-with-initial-value)
        input().checked = true;
        input().dispatchEvent({ type: 'change', target: input() });
        assert.equal(input().checked, true);

        // Unrelated parent re-render with identical checked=false must preserve local edit
        unrelated.value = 1;
        assert.equal(input().checked, true, 'Unrelated re-render must preserve uncontrolled checkbox state');

        // Actual prop change (false -> true -> false) syncs internalChecked
        checkedProp.value = true;
        assert.equal(input().checked, true);
        checkedProp.value = false;
        assert.equal(input().checked, false, 'NcCheckbox must sync when plain checked prop changes');
        render(null, host);
      }

      // 2. NcSlider: plain value prop updates without onChange/onInput, preserves local drag when prop unchanged
      {
        const host = document.createElement('div');
        document.body.appendChild(host);
        const valProp = signal(20);
        const unrelated = signal(0);
        render(
          h(() => h(NcSlider, { value: valProp.value, min: 0, max: 100, unit: `${unrelated.value}%` })),
          host,
        );
        const input = () => host.querySelector('input[type="range"]');
        assert.equal(input().getAttribute('aria-valuenow'), '20');

        // User drags slider locally
        input().value = '55';
        input().dispatchEvent({ type: 'input', target: input() });
        assert.equal(input().getAttribute('aria-valuenow'), '55');

        // Unrelated re-render preserves local value
        unrelated.value = 1;
        assert.equal(input().getAttribute('aria-valuenow'), '55');

        // Plain value prop update syncs internalVal
        valProp.value = 80;
        assert.equal(input().getAttribute('aria-valuenow'), '80');
        render(null, host);
      }

      // 3. NcDatepicker: plain value prop updates without onChange, preserves local pick when prop unchanged
      {
        const host = document.createElement('div');
        document.body.appendChild(host);
        const dateProp = signal('2026-05-10');
        const unrelated = signal(0);
        render(
          h(() => h(NcDatepicker, { value: dateProp.value, placeholder: `Pick ${unrelated.value}` })),
          host,
        );
        const input = () => host.querySelector('input.nc-datepicker-trigger-input');
        assert.equal(input().value, '2026-05-10');

        // User types & commits a different date locally
        input().value = '2026-05-22';
        input().dispatchEvent({ type: 'input', target: input() });
        input().dispatchEvent({ type: 'keydown', key: 'Enter', target: input() });
        assert.equal(input().value, '2026-05-22');

        // Unrelated re-render keeps local value
        unrelated.value = 1;
        assert.equal(input().value, '2026-05-22');

        // Plain value prop change syncs internalDate (and null clears it)
        dateProp.value = '2026-08-15';
        assert.equal(input().value, '2026-08-15');
        dateProp.value = null;
        assert.equal(input().value, '');
        render(null, host);
      }

      // 4. NcAutocomplete: plain value prop updates without onChange/onInput + controlled typing still intact
      {
        const host = document.createElement('div');
        document.body.appendChild(host);
        const acProp = signal('core');
        const unrelated = signal(0);
        const options = [
          { value: 'core', label: '@nulweld/web' },
          { value: 'orm', label: '@nulweld/orm' },
        ];
        render(
          h(() => h(NcAutocomplete, { value: acProp.value, options, placeholder: `P${unrelated.value}` })),
          host,
        );
        const input = () => host.querySelector('input.nc-input');
        assert.equal(input().value, '@nulweld/web');

        // User types locally without onChange
        input().value = 'custom';
        input().dispatchEvent({ type: 'input', target: input() });
        assert.equal(input().value, 'custom');

        // Unrelated re-render keeps local typed text
        unrelated.value = 1;
        assert.equal(input().value, 'custom');

        // Plain value prop update syncs internalText
        acProp.value = 'orm';
        assert.equal(input().value, '@nulweld/orm');
        render(null, host);

        // Controlled mode with onInput must keep raw typed text matching an option value
        const ctrlVal = signal('');
        render(
          h(() =>
            h(NcAutocomplete, {
              value: ctrlVal.value,
              options,
              onInput: (q) => {
                ctrlVal.value = q;
              },
            }),
          ),
          host,
        );
        input().value = 'core';
        input().dispatchEvent({ type: 'input', target: input() });
        assert.equal(input().value, 'core', 'Controlled NcAutocomplete must not overwrite typed text while typing');
        render(null, host);
      }

      // 5. NcFileUpload: plain files prop updates without onChange, preserves local removal when prop unchanged
      {
        const host = document.createElement('div');
        document.body.appendChild(host);
        const initialList = [{ id: 'f1', name: 'a.pdf', size: 100 }];
        const filesProp = signal(initialList);
        const unrelated = signal(0);
        render(
          h(() => h(NcFileUpload, { files: filesProp.value, hint: `H${unrelated.value}` })),
          host,
        );
        assert.equal(host.querySelectorAll('.nc-file-upload-item').length, 1);

        // Remove locally -> 0 items
        host.querySelector('[aria-label="Remove a.pdf"]').dispatchEvent({ type: 'click' });
        assert.equal(host.querySelectorAll('.nc-file-upload-item').length, 0);

        // Unrelated re-render with SAME files reference keeps 0 items
        unrelated.value = 1;
        assert.equal(host.querySelectorAll('.nc-file-upload-item').length, 0);

        // New files prop syncs internalFiles
        filesProp.value = [
          { id: 'f2', name: 'b.pdf', size: 200 },
          { id: 'f3', name: 'c.pdf', size: 300 },
        ];
        assert.equal(host.querySelectorAll('.nc-file-upload-item').length, 2);
        render(null, host);
      }

      // 6. NcTabs: plain activeId prop updates without onChange, preserves local tab click when prop unchanged
      {
        const host = document.createElement('div');
        document.body.appendChild(host);
        const activeProp = signal('a');
        const unrelated = signal(0);
        const tabs = [
          { id: 'a', label: 'Tab A', content: 'Panel A' },
          { id: 'b', label: 'Tab B', content: 'Panel B' },
          { id: 'c', label: 'Tab C', content: 'Panel C' },
        ];
        render(
          h(() => h(NcTabs, { tabs, activeId: activeProp.value, 'data-tick': String(unrelated.value) })),
          host,
        );
        assert.ok(host.textContent.includes('Panel A'));

        // User clicks Tab B locally
        host.querySelectorAll('button[role="tab"]')[1].dispatchEvent({ type: 'click' });
        assert.ok(host.textContent.includes('Panel B'));

        // Unrelated re-render preserves local selection (Tab B)
        unrelated.value = 1;
        assert.ok(host.textContent.includes('Panel B'));

        // Parent changes activeId prop (e.g. route navigation -> Tab C)
        activeProp.value = 'c';
        assert.ok(host.textContent.includes('Panel C'));
        render(null, host);
      }

      // 7. NcTree: plain expandedIds / selectedIds / checkedIds props update without callbacks & preserve local state
      {
        const host = document.createElement('div');
        document.body.appendChild(host);
        const nodes = [
          { id: 'root', label: 'Root', children: [{ id: 'child', label: 'Child' }] },
          { id: 'other', label: 'Other' },
        ];
        const expInit = [];
        const selInit = ['root'];
        const chkInit = [];
        const expProp = signal(expInit);
        const selProp = signal(selInit);
        const chkProp = signal(chkInit);
        const unrelated = signal(0);
        render(
          h(() =>
            h(NcTree, {
              nodes,
              checkable: true,
              expandedIds: expProp.value,
              selectedIds: selProp.value,
              checkedIds: chkProp.value,
              ariaLabel: `Tree ${unrelated.value}`,
            }),
          ),
          host,
        );
        assert.equal(host.querySelector('[data-tree-node-id="child"]'), null);
        assert.equal(host.querySelector('[data-tree-node-id="root"]').getAttribute('aria-selected'), 'true');

        // Local click selects 'other'
        host
          .querySelector('[data-tree-node-id="other"]')
          .querySelector('.nc-tree-node-row')
          .dispatchEvent({ type: 'click' });
        assert.equal(host.querySelector('[data-tree-node-id="other"]').getAttribute('aria-selected'), 'true');

        // Unrelated re-render preserves local selection
        unrelated.value = 1;
        assert.equal(host.querySelector('[data-tree-node-id="other"]').getAttribute('aria-selected'), 'true');

        // Plain prop updates sync expandedIds, selectedIds, checkedIds
        expProp.value = ['root'];
        selProp.value = ['child'];
        chkProp.value = ['child'];
        const childRow = host.querySelector('[data-tree-node-id="child"]');
        assert.ok(childRow, 'NcTree must expand when expandedIds prop updates');
        assert.equal(childRow.getAttribute('aria-selected'), 'true', 'NcTree must update selection when selectedIds prop updates');
        assert.equal(childRow.getAttribute('aria-checked'), 'true', 'NcTree must update check state when checkedIds prop updates');
        render(null, host);
      }
    } finally {
      if (prevWin === undefined) delete globalThis.window;
      else globalThis.window = prevWin;
    }
  });
});

test('M-32 & M-33 regressions: NcBreadcrumb stays expanded across fresh identical array refs; NcPopover disables VNode triggers & restores focus on Escape', async () => {
  await withMockDOM(async ({ document }) => {
    const prevWin = globalThis.window;
    globalThis.window = /** @type {any} */ ({
      innerHeight: 800,
      innerWidth: 1280,
      addEventListener() {},
      removeEventListener() {},
    });
    try {
      // M-32: NcBreadcrumb must NOT collapse an expanded trail on unrelated parent re-render passing fresh array ref
      {
        const host = document.createElement('div');
        document.body.appendChild(host);
        const tick = signal(0);
        const currentLeaf = signal('ORD-42');
        render(
          h(() =>
            h(NcBreadcrumb, {
              maxItems: 3,
              'data-tick': String(tick.value),
              items: [
                { id: 'home', label: 'Home', href: '/' },
                { id: 'ws', label: 'Workspace', href: '/ws' },
                { id: 'orders', label: 'Orders', href: '/ws/orders' },
                { id: 'leaf', label: currentLeaf.value },
              ],
            }),
          ),
          host,
        );

        const ellipsis = host.querySelector('.nc-breadcrumb-ellipsis');
        assert.ok(ellipsis, 'Breadcrumb should start collapsed');
        ellipsis.dispatchEvent({ type: 'click' });
        assert.equal(host.querySelector('.nc-breadcrumb-ellipsis'), null, 'Trail should now be expanded');

        // Trigger unrelated parent re-render (new array + new item object refs, same structural signature)
        tick.value = 1;
        assert.equal(
          host.querySelector('.nc-breadcrumb-ellipsis'),
          null,
          'Unrelated re-render with fresh array ref must NOT collapse expanded breadcrumb',
        );

        // Changing actual item content (label) must re-collapse
        currentLeaf.value = 'ORD-99';
        assert.ok(
          host.querySelector('.nc-breadcrumb-ellipsis'),
          'Changing breadcrumb item structural signature must re-collapse trail',
        );
        render(null, host);
      }

      // M-33a: NcPopover propagates disabled/aria-disabled to cloned VNode triggers and guards onClick
      {
        const host = document.createElement('div');
        document.body.appendChild(host);
        let nativeTriggerClicks = 0;
        let customTriggerClicks = 0;
        let hoverTriggerClicks = 0;

        render(
          h('div', null,
            h(NcPopover, {
              disabled: true,
              trigger: h('button', { type: 'button', class: 'btn-trig', onClick: () => nativeTriggerClicks++ }, 'Open'),
              content: 'Should not open',
            }),
            h(NcPopover, {
              disabled: true,
              trigger: h('span', { role: 'button', class: 'span-trig', onClick: () => customTriggerClicks++ }, 'Span'),
              content: 'Should not open',
            }),
            h(NcPopover, {
              disabled: true,
              triggerMode: 'hover',
              trigger: h('span', { role: 'button', class: 'hover-trig', onClick: () => hoverTriggerClicks++ }, 'Hover'),
              content: 'Should not open',
            }),
          ),
          host,
        );

        const btnTrig = host.querySelector('.btn-trig');
        assert.equal(btnTrig.disabled, true, 'Disabled NcPopover must set disabled on cloned button trigger');
        assert.equal(btnTrig.getAttribute('aria-disabled'), 'true');
        btnTrig.dispatchEvent({ type: 'click' });
        assert.equal(nativeTriggerClicks, 0);

        const spanTrig = host.querySelector('.span-trig');
        assert.equal(spanTrig.getAttribute('aria-disabled'), 'true');
        spanTrig.dispatchEvent({ type: 'click' });
        assert.equal(customTriggerClicks, 0, 'Disabled NcPopover must guard cloned trigger onClick even on non-native elements');

        const hoverTrig = host.querySelector('.hover-trig');
        assert.equal(hoverTrig.getAttribute('aria-disabled'), 'true');
        hoverTrig.dispatchEvent({ type: 'click' });
        assert.equal(hoverTriggerClicks, 0, 'Disabled hover NcPopover must not invoke trigger onClick');
        assert.equal(host.querySelector('.nc-popover-panel'), null);
        render(null, host);
      }

      // M-33b: NcPopover restores focus to trigger on Escape when focus is inside the popover panel (and not when outside)
      {
        const host = document.createElement('div');
        document.body.appendChild(host);
        const outsideBtn = document.createElement('button');
        document.body.appendChild(outsideBtn);

        render(
          h(NcPopover, {
            title: 'Actions',
            trigger: h('button', { type: 'button', class: 'esc-trig' }, 'Menu'),
            content: ({ close }) => h('button', { type: 'button', class: 'esc-inner', onClick: close }, 'Inner'),
          }),
          host,
        );

        const trig = host.querySelector('.esc-trig');
        trig.dispatchEvent({ type: 'click' });
        const innerBtn = host.querySelector('.esc-inner');
        assert.ok(innerBtn);
        innerBtn.focus();
        assert.equal(document.activeElement, innerBtn);

        document.dispatchEvent({ type: 'keydown', key: 'Escape' });
        assert.equal(host.querySelector('.nc-popover-panel'), null);
        assert.equal(
          document.activeElement,
          trig,
          'Closing NcPopover via Escape while focus is inside panel must restore focus to trigger',
        );

        // When focus is outside panel, Escape closes popover without stealing focus from unrelated element
        trig.dispatchEvent({ type: 'click' });
        assert.ok(host.querySelector('.nc-popover-panel'));
        outsideBtn.focus();
        assert.equal(document.activeElement, outsideBtn);
        document.dispatchEvent({ type: 'keydown', key: 'Escape' });
        assert.equal(host.querySelector('.nc-popover-panel'), null);
        assert.equal(document.activeElement, outsideBtn, 'Escape must not steal focus when activeElement was outside panel');
        render(null, host);

        // Also verify plain string trigger (fallback <button>) restores focus on Escape
        render(
          h(NcPopover, {
            trigger: 'Plain Trigger',
            content: h('button', { type: 'button', class: 'plain-inner' }, 'Action'),
          }),
          host,
        );
        const fallbackBtn = host.querySelector('nc-popover').querySelector('button');
        assert.ok(fallbackBtn);
        fallbackBtn.dispatchEvent({ type: 'click' });
        const plainInner = host.querySelector('.plain-inner');
        plainInner.focus();
        document.dispatchEvent({ type: 'keydown', key: 'Escape' });
        assert.equal(document.activeElement, fallbackBtn);
        render(null, host);
      }
    } finally {
      if (prevWin === undefined) delete globalThis.window;
      else globalThis.window = prevWin;
    }
  });
});

test('M-29 regression: NcPopover hover Escape does not re-open, stops Escape propagation, and honors disabled/loading trigger VNodes', async () => {
  await withMockDOM(async ({ document }) => {
    const prevWin = globalThis.window;
    globalThis.window = /** @type {any} */ ({
      innerHeight: 800,
      innerWidth: 1280,
      addEventListener() {},
      removeEventListener() {},
    });
    try {
      // 1. triggerMode="hover": Escape with focus inside panel closes without re-opening when trigger receives focus
      {
        const host = document.createElement('div');
        document.body.appendChild(host);
        let outerEscapes = 0;

        render(
          h(
            'div',
            {
              class: 'outer-drawer-shell',
              onKeyDown: (ev) => {
                if (ev.key === 'Escape') outerEscapes++;
              },
            },
            h(NcPopover, {
              triggerMode: 'hover',
              trigger: h('button', { type: 'button', class: 'hov-esc-trig' }, 'Hover Info'),
              content: h('button', { type: 'button', class: 'hov-esc-inner' }, 'Inside Action'),
            }),
          ),
          host,
        );

        const trig = host.querySelector('.hov-esc-trig');
        // Simulate real browser behavior where element.focus() synchronously dispatches bubbling focusin
        const origFocus = trig.focus.bind(trig);
        trig.focus = () => {
          origFocus();
          trig.dispatchEvent({ type: 'focusin', bubbles: true });
        };

        trig.dispatchEvent({ type: 'focusin', bubbles: true });
        const innerBtn = host.querySelector('.hov-esc-inner');
        assert.ok(innerBtn, 'Hover popover must open on focusin');
        innerBtn.focus();

        const notPrevented = innerBtn.dispatchEvent({
          type: 'keydown',
          key: 'Escape',
        });
        assert.equal(notPrevented, false, 'Escape closing NcPopover must call preventDefault()');
        assert.equal(outerEscapes, 0, 'Escape closing NcPopover must not bubble out to outer drawer/dialog container');
        assert.equal(document.activeElement, trig, 'Focus must return to trigger on Escape');
        assert.equal(
          host.querySelector('.nc-popover-panel'),
          null,
          'Restoring focus to trigger on Escape must NOT immediately re-open triggerMode="hover" popover',
        );

        // Subsequent deliberate focusin still re-opens hover popover (flag is one-shot)
        trig.dispatchEvent({ type: 'focusin', bubbles: true });
        assert.ok(host.querySelector('.nc-popover-panel'), 'Subsequent focusin must re-open hover popover');

        // Document-level Escape dispatch also calls preventDefault() and stopPropagation()
        let docPrevented = false;
        let docStopped = false;
        document.dispatchEvent({
          type: 'keydown',
          key: 'Escape',
          preventDefault() { docPrevented = true; },
          stopPropagation() { docStopped = true; },
        });
        assert.equal(docPrevented, true);
        assert.equal(docStopped, true);
        assert.equal(host.querySelector('.nc-popover-panel'), null);
        render(null, host);
      }

      // 2. Trigger VNode with disabled / loading / aria-disabled="true" must not open popover
      {
        const host = document.createElement('div');
        document.body.appendChild(host);
        render(
          h(
            'div',
            null,
            h(NcPopover, {
              defaultOpen: true,
              trigger: h('button', { type: 'button', class: 'trig-dis', disabled: true }, 'Disabled Btn'),
              content: 'Blocked 1',
            }),
            h(NcPopover, {
              trigger: h(NcButton, { class: 'trig-load', loading: true }, 'Loading Btn'),
              content: 'Blocked 2',
            }),
            h(NcPopover, {
              triggerMode: 'hover',
              trigger: h('span', { role: 'button', class: 'trig-aria-dis', 'aria-disabled': 'true' }, 'Aria Disabled'),
              content: 'Blocked 3',
            }),
          ),
          host,
        );

        assert.equal(host.querySelector('.nc-popover-panel'), null, 'defaultOpen must not open when trigger VNode is disabled');

        const loadBtn = host.querySelector('.trig-load');
        loadBtn.dispatchEvent({ type: 'click' });
        assert.equal(host.querySelector('.nc-popover-panel'), null, 'loading trigger VNode must not open popover');

        const ariaDis = host.querySelector('.trig-aria-dis');
        ariaDis.dispatchEvent({ type: 'click' });
        const ariaHost = ariaDis.parentNode;
        ariaHost.dispatchEvent({ type: 'mouseenter' });
        ariaHost.dispatchEvent({ type: 'focusin' });
        assert.equal(host.querySelector('.nc-popover-panel'), null, 'aria-disabled="true" trigger VNode must not open popover');
        render(null, host);
      }
    } finally {
      if (prevWin === undefined) delete globalThis.window;
      else globalThis.window = prevWin;
    }
  });
});

test('M-32 regression: NcTree/NcFileUpload preserve edits across inline array literals, NcBreadcrumb reacts to Signal items, NcAccordionItem syncs plain expanded', async () => {
  await withMockDOM(async ({ document }) => {
    // 1. NcTree with fresh inline array literals on parent re-render must NOT clobber uncontrolled edits
    {
      const host = document.createElement('div');
      document.body.appendChild(host);
      const tick = signal(0);
      const overrideExpanded = signal(null);
      const nodes = [
        { id: 'root', label: 'Root', children: [{ id: 'child', label: 'Child' }] },
        { id: 'other', label: 'Other' },
      ];
      render(
        h(() =>
          h(NcTree, {
            nodes,
            checkable: true,
            expandedIds: overrideExpanded.value ?? ['root'],
            selectedIds: ['root'],
            checkedIds: [],
            ariaLabel: `Tree ${tick.value}`,
          }),
        ),
        host,
      );

      assert.ok(host.querySelector('[data-tree-node-id="child"]'), 'Initially expanded');
      // User collapses root, selects other, checks other
      host.querySelector('[data-tree-node-id="root"]').querySelector('.nc-tree-expand-btn').dispatchEvent({ type: 'click' });
      host.querySelector('[data-tree-node-id="other"]').querySelector('.nc-tree-node-row').dispatchEvent({ type: 'click' });
      host.querySelector('[data-tree-node-id="other"]').dispatchEvent({ type: 'keydown', key: ' ' });
      assert.equal(host.querySelector('[data-tree-node-id="child"]'), null);
      assert.equal(host.querySelector('[data-tree-node-id="other"]').getAttribute('aria-selected'), 'true');
      assert.equal(host.querySelector('[data-tree-node-id="other"]').getAttribute('aria-checked'), 'true');

      // Parent re-renders passing brand-new inline array literals with identical contents
      tick.value = 1;
      assert.equal(host.querySelector('[data-tree-node-id="child"]'), null, 'Inline expandedIds literal must not clobber local collapse');
      assert.equal(host.querySelector('[data-tree-node-id="other"]').getAttribute('aria-selected'), 'true', 'Inline selectedIds literal must not clobber local selection');
      assert.equal(host.querySelector('[data-tree-node-id="other"]').getAttribute('aria-checked'), 'true', 'Inline checkedIds literal must not clobber local check');

      // Structural change DOES sync
      overrideExpanded.value = ['root', 'other'];
      assert.ok(host.querySelector('[data-tree-node-id="child"]'), 'Actual expandedIds content change must sync');
      render(null, host);
    }

    // 2. NcFileUpload with fresh inline array literal on parent re-render must NOT clobber local edits
    {
      const host = document.createElement('div');
      document.body.appendChild(host);
      const tick = signal(0);
      const overrideFiles = signal(null);
      render(
        h(() =>
          h(NcFileUpload, {
            files: overrideFiles.value ?? [{ id: 'f1', name: 'spec.pdf', size: 1024 }],
            hint: `Hint ${tick.value}`,
          }),
        ),
        host,
      );
      assert.equal(host.querySelectorAll('.nc-file-upload-item').length, 1);

      // User removes file locally
      host.querySelector('[aria-label="Remove spec.pdf"]').dispatchEvent({ type: 'click' });
      assert.equal(host.querySelectorAll('.nc-file-upload-item').length, 0);

      // Unrelated re-render with fresh inline array/object literal preserves local removal
      tick.value = 1;
      assert.equal(
        host.querySelectorAll('.nc-file-upload-item').length,
        0,
        'Fresh inline files array literal with identical content must not restore locally removed file',
      );

      // Genuine prop update syncs
      overrideFiles.value = [{ id: 'f2', name: 'next.pdf', size: 2048 }];
      assert.equal(host.querySelectorAll('.nc-file-upload-item').length, 1);
      assert.ok(host.textContent.includes('next.pdf'));
      render(null, host);
    }

    // 3. NcBreadcrumb observes Signal items updates reactively to re-collapse when trail changes
    {
      const host = document.createElement('div');
      document.body.appendChild(host);
      const itemsSig = signal([
        { id: '1', label: 'Home', href: '/' },
        { id: '2', label: 'ERP', href: '/erp' },
        { id: '3', label: 'Orders', href: '/erp/orders' },
        { id: '4', label: 'ORD-100' },
      ]);
      render(h(NcBreadcrumb, { items: itemsSig, maxItems: 3 }), host);
      assert.ok(host.querySelector('.nc-breadcrumb-ellipsis'), 'Should start collapsed');

      host.querySelector('.nc-breadcrumb-ellipsis').dispatchEvent({ type: 'click' });
      assert.equal(host.querySelector('.nc-breadcrumb-ellipsis'), null, 'Should expand on ellipsis click');

      // Structurally identical Signal emission stays expanded
      itemsSig.value = [
        { id: '1', label: 'Home', href: '/' },
        { id: '2', label: 'ERP', href: '/erp' },
        { id: '3', label: 'Orders', href: '/erp/orders' },
        { id: '4', label: 'ORD-100' },
      ];
      assert.equal(host.querySelector('.nc-breadcrumb-ellipsis'), null, 'Structurally identical Signal update must stay expanded');

      // Changing Signal items content re-collapses trail
      itemsSig.value = [
        { id: '1', label: 'Home', href: '/' },
        { id: '2', label: 'ERP', href: '/erp' },
        { id: '3', label: 'Invoices', href: '/erp/invoices' },
        { id: '5', label: 'INV-200' },
      ];
      assert.ok(
        host.querySelector('.nc-breadcrumb-ellipsis'),
        'Signal items update with new trail must re-collapse NcBreadcrumb',
      );
      render(null, host);
    }

    // 4. Standalone NcAccordionItem syncs plain expanded prop changes while preserving local toggle on unrelated re-renders
    {
      const host = document.createElement('div');
      document.body.appendChild(host);
      const expandedProp = signal(false);
      const unrelated = signal(0);
      render(
        h(() =>
          h(NcAccordionItem, { expanded: expandedProp.value, title: `Details ${unrelated.value}` }, 'Panel Content'),
        ),
        host,
      );
      const header = () => host.querySelector('button.nc-accordion-header');
      assert.equal(header().getAttribute('aria-expanded'), 'false');

      // Local click toggles expanded -> true
      header().dispatchEvent({ type: 'click' });
      assert.equal(header().getAttribute('aria-expanded'), 'true');

      // Unrelated parent re-render preserves local state
      unrelated.value = 1;
      assert.equal(header().getAttribute('aria-expanded'), 'true');

      // Plain expanded prop change syncs localExpanded
      expandedProp.value = true;
      assert.equal(header().getAttribute('aria-expanded'), 'true');
      expandedProp.value = false;
      assert.equal(header().getAttribute('aria-expanded'), 'false', 'NcAccordionItem must sync plain expanded prop updates');
      render(null, host);
    }
  });
});
