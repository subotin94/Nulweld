// @ts-check
/**
 * Repro-first regression tests derived from real upstream GitHub issues in
 * microsoft/fluentui, radix-ui/primitives, and angular/components covering
 * @nulweld/styles (CSS design system) and @nulweld/components (Fluent UI components).
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { h, Component, signal, batch, render, renderToString } from '../../packages/core/index.js';
import {
  NcAccordion,
  NcAccordionItem,
  NcAutocomplete,
  NcButton,
  NcCheckbox,
  NcDatepicker,
  NcDialogHost,
  NcDrawer,
  NcMenu,
  NcMenuItem,
  NcPopover,
  NcSlider,
  NcStepper,
  NcTable,
  NcToastHost,
  NcTooltip,
  createDialogService,
  createToastService,
} from '../../packages/components/index.js';
import { withMockDOM } from './_mock-dom.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const STYLES_DIR = path.resolve(__dirname, '../../packages/styles');

async function flush() {
  await Promise.resolve();
  await Promise.resolve();
}

function readStyles() {
  return {
    bridgeCss: fs.readFileSync(path.join(STYLES_DIR, 'bridge.css'), 'utf8'),
    bundleCss: fs.readFileSync(path.join(STYLES_DIR, 'nulweld-styles.css'), 'utf8'),
  };
}

/**
 * Extract all top/nested CSS block bodies matching an `@media (...)` header in O(n).
 * @param {string} css
 * @param {string} querySubstring
 * @returns {string}
 */
function extractMediaBlocks(css, querySubstring) {
  const parts = [];
  let idx = 0;
  while ((idx = css.indexOf(querySubstring, idx)) !== -1) {
    const open = css.indexOf('{', idx);
    if (open === -1) break;
    let depth = 1;
    let i = open + 1;
    while (i < css.length && depth > 0) {
      if (css[i] === '{') depth++;
      else if (css[i] === '}') depth--;
      i++;
    }
    parts.push(css.slice(open + 1, i - 1));
    idx = i;
  }
  return parts.join('\n');
}

// ---------------------------------------------------------------------------
// 1. Windows High Contrast Mode (@media (forced-colors: active))
//    Upstream: microsoft/fluentui#36676, microsoft/fluentui#37659,
//              microsoft/fluentui#37662
// ---------------------------------------------------------------------------

test('styles: @media (forced-colors: active) preserves button, switch, tab, slider, progress, overlay & focus visibility (fluentui#36676, #37659, #37662)', () => {
  const { bridgeCss, bundleCss } = readStyles();

  for (const [label, css] of [
    ['bridge.css', bridgeCss],
    ['nulweld-styles.css', bundleCss],
  ]) {
    const hcSection = extractMediaBlocks(css, '@media (forced-colors: active)');
    assert.ok(hcSection.length > 0, `${label}: must include @media (forced-colors: active) block`);

    // Filled/ghost buttons & disabled state distinction (fluentui#37659)
    assert.ok(hcSection.includes('[ncButton]') && hcSection.includes('ButtonBorder'), `${label}: buttons need ButtonBorder in forced-colors`);
    assert.ok(hcSection.includes('[ncButton]:disabled') && hcSection.includes('GrayText'), `${label}: disabled buttons need GrayText in forced-colors`);

    // Switch / toggle indicator & disabled distinction (fluentui#36676, #37659)
    assert.ok(hcSection.includes('.nc-toggle-track') && hcSection.includes('ButtonBorder'), `${label}: toggle track needs ButtonBorder`);
    assert.ok(hcSection.includes('.nc-toggle-checked .nc-toggle-track') && hcSection.includes('Highlight'), `${label}: checked toggle track needs Highlight`);
    assert.ok(hcSection.includes('.nc-toggle-checked .nc-toggle-thumb') && hcSection.includes('HighlightText'), `${label}: checked toggle thumb needs HighlightText`);
    assert.ok(hcSection.includes('.nc-toggle-disabled') && hcSection.includes('GrayText'), `${label}: disabled toggle needs GrayText`);

    // Selected disabled Tab indicator visibility (fluentui#37662)
    assert.ok(hcSection.includes('.nc-tabs-tab-active'), `${label}: active tab needs Highlight indicator`);
    assert.ok(hcSection.includes('.nc-tabs-tab-active.nc-tabs-tab-disabled'), `${label}: selected disabled tab needs GrayText indicator`);

    // Slider, progress bar, checkbox, radio dot, overlays, and focus-visible outlines
    assert.ok(hcSection.includes('.nc-slider-fill'), `${label}: slider fill needs Highlight`);
    assert.ok(hcSection.includes('.nc-progress-bar-fill'), `${label}: progress bar fill needs Highlight`);
    assert.ok(hcSection.includes('.nc-radio-button-checked .nc-radio-button-dot'), `${label}: checked radio dot needs HighlightText`);
    assert.ok(hcSection.includes('.nc-checkbox.nc-checkbox-disabled.nc-checkbox-checked .nc-checkbox-box'), `${label}: disabled+checked checkbox needs GrayText`);
    assert.ok(hcSection.includes('.nc-radio-button-disabled.nc-radio-button-checked .nc-radio-button-control'), `${label}: disabled+checked radio needs GrayText`);
    assert.ok(hcSection.includes('.nc-dialog') && hcSection.includes('CanvasText'), `${label}: overlay panels need CanvasText border when shadows are stripped`);
    assert.ok(hcSection.includes('2px solid Highlight'), `${label}: focus indicators need Highlight outline in forced-colors`);
  }
});

// ---------------------------------------------------------------------------
// 2. Dark-theme WCAG AA contrast for Datepicker, Checkbox, Radio, and Toggle
//    Upstream: microsoft/fluentui#22660, microsoft/fluentui#11579
// ---------------------------------------------------------------------------

test('styles: .nc-theme-dark enforces WCAG AA contrast on Datepicker selected cells, Checkbox icons, Radio dots & Toggle thumbs without out-specificating WHCM (fluentui#22660, #11579)', () => {
  const { bridgeCss, bundleCss } = readStyles();

  for (const [label, css] of [
    ['bridge.css', bridgeCss],
    ['nulweld-styles.css', bundleCss],
  ]) {
    // Use :where(.nc-theme-dark) (zero added specificity) so later @media (forced-colors: active)
    // HighlightText/GrayText rules cleanly win under .nc-theme-dark + WHCM.
    assert.ok(
      css.includes(':where(.nc-theme-dark) .nc-datepicker-day-selected'),
      `${label}: dark selected datepicker day must use :where(.nc-theme-dark) so WHCM HighlightText is not overridden`,
    );
    assert.ok(
      css.includes(':where(.nc-theme-dark) .nc-datepicker-cell-active'),
      `${label}: dark active datepicker month/year cell must use :where(.nc-theme-dark)`,
    );
    assert.ok(
      css.includes(':where(.nc-theme-dark) .nc-checkbox.nc-checkbox-checked .nc-checkbox-box'),
      `${label}: dark checked/indeterminate checkbox icon must use :where(.nc-theme-dark)`,
    );
    assert.ok(
      css.includes(':where(.nc-theme-dark) .nc-radio-button-checked .nc-radio-button-dot'),
      `${label}: dark checked radio dot must use :where(.nc-theme-dark)`,
    );
    assert.ok(
      css.includes(':where(.nc-theme-dark) .nc-toggle-checked .nc-toggle-thumb'),
      `${label}: dark checked toggle thumb must use :where(.nc-theme-dark)`,
    );
    assert.equal(
      css.includes('.nc-theme-dark .nc-datepicker-day-selected'),
      false,
      `${label}: must not use higher-specificity .nc-theme-dark selector that defeats forced-colors`,
    );
  }
});

// ---------------------------------------------------------------------------
// 3. prefers-reduced-motion: reduce parity & minimal indeterminate animations
//    Upstream: angular/components#31265
// ---------------------------------------------------------------------------

test('styles: prefers-reduced-motion guards bridge transitions, stops decorative entrance motion, and slows indeterminate progress/spinners (angular/components#31265)', () => {
  const { bridgeCss, bundleCss } = readStyles();

  // Verify no un-guarded `transition:` sits outside @media (prefers-reduced-motion: no-preference) in bridge.css
  const noPrefMatches = [...bridgeCss.matchAll(/@media\s*\(prefers-reduced-motion:\s*no-preference\)\s*\{/g)];
  assert.ok(noPrefMatches.length >= 1, 'bridge.css must contain prefers-reduced-motion: no-preference guards');

  let depth = 0;
  let motionMediaDepth = -1;
  const lines = bridgeCss.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/@media\s*\(prefers-reduced-motion:\s*no-preference\)/.test(line)) {
      motionMediaDepth = depth + 1;
    }
    if (/^\s*transition\s*:/.test(line) && motionMediaDepth === -1) {
      assert.fail(`bridge.css:${i + 1} has un-guarded transition outside @media (prefers-reduced-motion: no-preference): ${line.trim()}`);
    }
    for (const ch of line) {
      if (ch === '{') depth++;
      else if (ch === '}') {
        if (depth === motionMediaDepth) motionMediaDepth = -1;
        depth--;
      }
    }
  }

  for (const [label, css] of [
    ['bridge.css', bridgeCss],
    ['nulweld-styles.css', bundleCss],
  ]) {
    const reduceSection = extractMediaBlocks(css, '@media (prefers-reduced-motion: reduce)');
    assert.ok(
      reduceSection.includes('.nc-menu-panel') && reduceSection.includes('animation: none;'),
      `${label}: reduced-motion must disable decorative entrance animations on menu/tooltip/dialog/toast`,
    );
    assert.ok(
      reduceSection.includes('.nc-progress-bar-indeterminate .nc-progress-bar-fill') &&
        reduceSection.includes('animation-duration:'),
      `${label}: reduced-motion must provide minimal/slowed indeterminate progress bar animation (angular/components#31265)`,
    );
    assert.ok(
      reduceSection.includes('.nc-spinner-icon') && reduceSection.includes('animation-duration:'),
      `${label}: reduced-motion must slow spinner animation`,
    );
    assert.ok(
      css.includes('.nc-toast:hover .nc-toast-progress') &&
        css.includes('.nc-toast:focus-within .nc-toast-progress') &&
        css.includes('animation-play-state: paused;'),
      `${label}: toast progress bar must pause on hover and focus-within`,
    );
  }
});

// ---------------------------------------------------------------------------
// 4. Table sticky headers, focus-visible on clickable rows & menu items
//    Upstream: microsoft/fluentui#13760
// ---------------------------------------------------------------------------

test('NcTable & styles: stickyHeader enables sticky thead without overflow:hidden clipping + focus-visible on clickable rows & menu items (fluentui#13760)', () => {
  const { bridgeCss, bundleCss } = readStyles();

  for (const [label, css] of [
    ['bridge.css', bridgeCss],
    ['nulweld-styles.css', bundleCss],
  ]) {
    assert.ok(
      css.includes('.nc-table-wrapper.nc-table-sticky-header .nc-table') && css.includes('overflow: visible;'),
      `${label}: sticky-header table must override overflow:hidden so position:sticky works`,
    );
    assert.ok(
      css.includes('.nc-table-sticky') && css.includes('top: 0;') && css.includes('background: var(--table-header-background);'),
      `${label}: .nc-table-sticky must pin top:0 with opaque --table-header-background`,
    );
    assert.ok(
      css.includes('.nc-row-clickable:focus-visible'),
      `${label}: clickable table rows need a visible :focus-visible outline`,
    );
    assert.ok(
      css.includes('.nc-menu-item-btn:focus-visible'),
      `${label}: menu items need a visible :focus-visible outline`,
    );
  }

  const html = renderToString(
    h(NcTable, {
      stickyHeader: true,
      maxHeight: '320px',
      columns: [
        { key: 'sku', label: 'SKU', sortable: true },
        { key: 'qty', label: 'Qty', align: 'right' },
      ],
      rows: [{ id: 1, sku: 'A-100', qty: 12 }],
    }),
  );
  assert.ok(html.includes('nc-table-sticky-header'), 'stickyHeader must add nc-table-sticky-header to wrapper');
  assert.ok(html.includes('max-height: 320px') || html.includes('max-height:320px'), 'maxHeight must apply sanitized max-height');
  assert.ok(html.includes('nc-table-sticky'), 'stickyHeader must mark header cells with nc-table-sticky');

  const unsafeHtml = renderToString(
    h(NcTable, {
      stickyHeader: true,
      maxHeight: '320px; background: url(javascript:alert(1))',
      columns: [{ key: 'sku', label: 'SKU' }],
      rows: [],
    }),
  );
  assert.equal(unsafeHtml.includes('javascript:'), false, 'NcTable maxHeight must reject unsafe CSS values');
});

// ---------------------------------------------------------------------------
// 5. NcSlider: decimal step float precision, max value reachability, min > max,
//    and RTL logical tick/toggle/toast alignment
//    Upstream: microsoft/fluentui#29621, #6877, #28914, #33592;
//              angular/components#27272
// ---------------------------------------------------------------------------

test('NcSlider & styles: fixes decimal step precision, max tick/value reachability, inverted min/max, and RTL rules (fluentui#29621, #6877, #33592; angular#27272)', async () => {
  const { bridgeCss, bundleCss } = readStyles();
  for (const [label, css] of [
    ['bridge.css', bridgeCss],
    ['nulweld-styles.css', bundleCss],
  ]) {
    assert.ok(css.includes("[dir='rtl'] .nc-slider-tick") && css.includes('translateX(50%)'), `${label}: RTL slider tick transform`);
    assert.ok(css.includes("[dir='rtl'] .nc-toggle-checked .nc-toggle-thumb") && css.includes('-100%'), `${label}: RTL toggle thumb transform`);
    assert.ok(css.includes("[dir='rtl'] .nc-toast-accent"), `${label}: RTL toast accent edge`);
  }

  // 1. Decimal range 0..0.3 step 0.1 must emit 4 ticks including 0.3 (0.3 / 0.1 = 2.9999999999999996 bug)
  const decimalSsr = renderToString(
    h(NcSlider, { min: 0, max: 0.3, step: 0.1, value: 0.3, showTicks: true, showValue: true }),
  );
  const tickCount = (decimalSsr.match(/class="nc-slider-tick(?=[" ])/g) || []).length;
  assert.equal(tickCount, 4, `Expected 4 ticks (0, 0.1, 0.2, 0.3), got ${tickCount}`);
  assert.ok(decimalSsr.includes('inset-inline-start:'), 'Slider ticks must use logical inset-inline-start for RTL support');

  // 2. Non-divisible max (0..10 step 3) includes final max tick and allows reaching max=10 (angular/components#27272)
  const nonDivSsr = renderToString(
    h(NcSlider, { min: 0, max: 10, step: 3, value: 10, showTicks: true, showValue: true }),
  );
  const nonDivTicks = (nonDivSsr.match(/class="nc-slider-tick(?=[" ])/g) || []).length;
  assert.equal(nonDivTicks, 5, 'Ticks for min=0 max=10 step=3 must include 0, 3, 6, 9, and max endpoint 10');

  // 3. Inverted min > max must not produce negative/NaN fill percentage
  const invSsr = renderToString(h(NcSlider, { min: 100, max: 0, value: 50 }));
  assert.equal(invSsr.includes('NaN'), false);
  assert.match(invSsr, /width:\s*50%/);

  // 4. Float drift normalization on input event (0.30000000000000004 -> 0.3)
  await withMockDOM(async ({ document }) => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const emitted = [];
    render(
      h(NcSlider, {
        min: 0,
        max: 1,
        step: 0.1,
        value: 0.1,
        showValue: true,
        onChange: (v) => emitted.push(v),
      }),
      host,
    );
    const input = host.querySelector('input.nc-slider-input');
    input.value = '0.30000000000000004';
    input.dispatchEvent({ type: 'input', target: input });
    await flush();
    assert.deepEqual(emitted, [0.3], 'Float drift value 0.30000000000000004 must normalize to 0.3');

    // Non-divisible max value (max=10, step=3) must stay exact 10 when dragged to max
    emitted.length = 0;
    render(
      h(NcSlider, {
        min: 0,
        max: 10,
        step: 3,
        value: 0,
        onChange: (v) => emitted.push(v),
      }),
      host,
    );
    const input2 = host.querySelector('input.nc-slider-input');
    input2.value = '10';
    input2.dispatchEvent({ type: 'input', target: input2 });
    await flush();
    assert.deepEqual(emitted, [10], 'Dragging slider to non-step-multiple max=10 must emit exact 10');

    render(null, host);
  });
});

// ---------------------------------------------------------------------------
// 6. NcToastHost & createToastService: pause/resume on hover & focus + cleanup
//    Upstream: radix-ui/primitives#2233, radix-ui/primitives#3703
// ---------------------------------------------------------------------------

test('createToastService & NcToastHost: pause/resume on hover and focus prevents premature dismissal without stalling (radix-ui/primitives#2233, #3703)', async () => {
  const svc = createToastService();
  assert.equal(typeof svc.pause, 'function', 'createToastService must expose pause(id)');
  assert.equal(typeof svc.resume, 'function', 'createToastService must expose resume(id)');

  const id = svc.show({ message: 'Saving...', durationMs: 60 });
  await new Promise((r) => setTimeout(r, 20));
  svc.pause(id);
  // Idempotent duplicate pause (e.g., mouseenter + focusin) must not break resume
  svc.pause(id);

  await new Promise((r) => setTimeout(r, 80));
  assert.equal(svc.toasts.value.length, 1, 'Paused toast must remain visible past its original durationMs');

  svc.resume(id);
  await new Promise((r) => setTimeout(r, 90));
  assert.equal(svc.toasts.value.length, 0, 'Resumed toast must dismiss after remaining time without stalling');

  // Interactive DOM hover/focus wiring in NcToastHost
  await withMockDOM(async ({ document }) => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const domSvc = createToastService();

    render(h(() => h(NcToastHost, { service: domSvc })), host);
    domSvc.show({ title: 'Notice', message: 'Hover me', durationMs: 60 });
    await flush();

    const toastEl = host.querySelector('.nc-toast');
    const closeBtn = host.querySelector('.nc-toast-close');
    assert.ok(toastEl && closeBtn);

    // Mouse enter pauses timer
    toastEl.dispatchEvent({ type: 'mouseenter' });
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(domSvc.toasts.value.length, 1, 'Toast must stay mounted while hovered');

    // Focus moves inside toast (to close button): focusout to child must NOT resume while focus remains inside
    toastEl.dispatchEvent({ type: 'focusin', target: closeBtn });
    toastEl.dispatchEvent({ type: 'mouseleave' });
    await new Promise((r) => setTimeout(r, 70));
    assert.equal(domSvc.toasts.value.length, 1, 'Toast must stay paused while focus remains inside toast');

    // Focusout to internal descendant must not resume
    toastEl.dispatchEvent({ type: 'focusout', target: toastEl, relatedTarget: closeBtn });
    await new Promise((r) => setTimeout(r, 70));
    assert.equal(domSvc.toasts.value.length, 1, 'Internal focus move within toast must not resume dismissal');

    // Focus leaves toast completely -> resumes and dismisses cleanly
    toastEl.dispatchEvent({ type: 'focusout', target: closeBtn, relatedTarget: document.body });
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(domSvc.toasts.value.length, 0, 'Toast must dismiss once both hover and focus leave');

    render(null, host);
    domSvc.clear();
  });
});

// ---------------------------------------------------------------------------
// 7. NcDialogHost & NcDrawer: focus restoration & nested modal stack
//    Upstream: radix-ui/primitives#3116, #4254, #2815
// ---------------------------------------------------------------------------

test('NcDialogHost & NcDrawer: restores focus to trigger element across single and nested modals (radix-ui/primitives#3116, #4254, #2815)', async () => {
  await withMockDOM(async ({ document }) => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const svc = createDialogService();

    render(
      h(() =>
        h(
          'div',
          null,
          h('button', { type: 'button', class: 'open-outer' }, 'Open Outer'),
          h(NcDialogHost, { service: svc }),
        ),
      ),
      host,
    );

    const outerTrigger = host.querySelector('.open-outer');
    outerTrigger.focus();
    assert.equal(document.activeElement === outerTrigger, true);

    // Open outer dialog containing an inner trigger button
    const outerRef = svc.open({
      title: 'Outer Modal',
      content: h('button', { type: 'button', class: 'open-inner' }, 'Open Inner'),
    });
    await flush();

    const innerTrigger = host.querySelector('.open-inner');
    assert.ok(innerTrigger);
    innerTrigger.focus();
    assert.equal(document.activeElement === innerTrigger, true);

    // Open nested inner dialog while innerTrigger is focused
    const innerRef = svc.open({
      title: 'Inner Modal',
      content: h('button', { type: 'button', class: 'inside-inner' }, 'Inner Action'),
    });
    await flush();

    const insideInner = host.querySelector('.inside-inner');
    insideInner.focus();
    assert.equal(document.activeElement === insideInner, true);

    // Closing inner dialog restores focus to innerTrigger (inside outer dialog)
    innerRef.close();
    await flush();
    assert.equal(document.activeElement === innerTrigger, true, 'Closing nested dialog must restore focus to outer dialog trigger');

    // Closing outer dialog restores focus to outerTrigger
    outerRef.close();
    await flush();
    assert.equal(document.activeElement === outerTrigger, true, 'Closing outer dialog must restore focus to original trigger');

    // NcDrawer focus restoration when closed programmatically or via Escape
    const drawerOpen = signal(false);
    render(
      h(() =>
        h(
          'div',
          null,
          h('button', { type: 'button', class: 'open-drawer' }, 'Open Drawer'),
          h(
            NcDrawer,
            { open: drawerOpen, title: 'Details', onClose: () => (drawerOpen.value = false) },
            h('button', { type: 'button', class: 'drawer-action' }, 'Save'),
          ),
        ),
      ),
      host,
    );

    const drawerTrigger = host.querySelector('.open-drawer');
    drawerTrigger.focus();
    drawerOpen.value = true;
    await flush();

    const drawerAction = host.querySelector('.drawer-action');
    drawerAction.focus();
    assert.equal(document.activeElement === drawerAction, true);

    drawerOpen.value = false;
    await flush();
    assert.equal(document.activeElement === drawerTrigger, true, 'Closing NcDrawer must restore focus to trigger button');

    render(null, host);
  });
});

// ---------------------------------------------------------------------------
// 8. NcCheckbox: simultaneous checked + indeterminate state & mount sync
//    Upstream: angular/components#26709
// ---------------------------------------------------------------------------

test('NcCheckbox: indeterminate takes precedence over checked with aria-checked="mixed" in SSR and DOM (angular/components#26709)', async () => {
  const ssr = renderToString(
    h(NcCheckbox, { checked: true, indeterminate: true, label: 'Select all' }),
  );
  assert.ok(ssr.includes('nc-checkbox-indeterminate'), 'Must render indeterminate visual class even when checked=true');
  assert.equal(ssr.includes('nc-checkbox-checked'), false, 'Must not apply nc-checkbox-checked while indeterminate=true');
  assert.ok(ssr.includes('M2 5H8'), 'Must render indeterminate dash icon');
  assert.ok(ssr.includes('aria-checked="mixed"'), 'Input must expose aria-checked="mixed" for SSR & a11y tree parity');

  await withMockDOM(async ({ document }) => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    render(h(NcCheckbox, { checked: true, indeterminate: true, label: 'Partial', onChange: () => {} }), host);
    await flush();

    const input = host.querySelector('input.nc-checkbox-input');
    assert.ok(input);
    assert.equal(input.indeterminate, true, 'DOM input.indeterminate must be true immediately on mount');
    assert.equal(input.getAttribute('aria-checked'), 'mixed');

    // Controlled click when parent keeps indeterminate=true must re-sync DOM input.indeterminate
    input.indeterminate = false;
    input.checked = false;
    input.dispatchEvent({ type: 'change', target: input });
    await flush();
    assert.equal(input.indeterminate, true, 'Controlled indeterminate checkbox must re-sync DOM indeterminate after click');

    render(null, host);
  });
});

// ---------------------------------------------------------------------------
// 9. NcAccordion: WAI-ARIA APG keyboard navigation & nested isolation
//    Upstream: radix-ui/primitives#2903, angular/components#32995
// ---------------------------------------------------------------------------

test('NcAccordion: ArrowDown/ArrowUp/Home/End move focus across enabled headers and respect nested accordion boundaries (radix-ui/primitives#2903, angular#32995)', async () => {
  await withMockDOM(async ({ document }) => {
    const host = document.createElement('div');
    document.body.appendChild(host);

    render(
      h(
        NcAccordion,
        null,
        h(
          NcAccordionItem,
          { id: 'o1', title: 'Outer 1', expanded: true },
          h(NcAccordion, {
            items: [
              { id: 'i1', title: 'Inner 1', content: 'Inner Body 1' },
              { id: 'i2', title: 'Inner 2', content: 'Inner Body 2' },
            ],
          }),
        ),
        h(NcAccordionItem, { id: 'o2', title: 'Outer 2 (disabled)', disabled: true }, 'Disabled Body'),
        h(NcAccordionItem, { id: 'o3', title: 'Outer 3' }, 'Outer Body 3'),
      ),
      host,
    );

    const allHeaders = host.querySelectorAll('button.nc-accordion-header');
    const outer1 = allHeaders.find((b) => b.textContent.includes('Outer 1'));
    const outer3 = allHeaders.find((b) => b.textContent.includes('Outer 3'));
    const inner1 = allHeaders.find((b) => b.textContent.includes('Inner 1'));
    const inner2 = allHeaders.find((b) => b.textContent.includes('Inner 2'));
    assert.ok(outer1 && outer3 && inner1 && inner2);

    // Outer ArrowDown skips disabled Outer 2 AND skips nested Inner headers -> lands on Outer 3
    outer1.focus();
    outer1.dispatchEvent({ type: 'keydown', key: 'ArrowDown' });
    assert.equal(document.activeElement === outer3, true, 'ArrowDown on Outer 1 must skip disabled Outer 2 and nested headers');

    // Outer ArrowDown wraps back to Outer 1
    outer3.dispatchEvent({ type: 'keydown', key: 'ArrowDown' });
    assert.equal(document.activeElement === outer1, true, 'ArrowDown on last outer header must wrap to first');

    // Outer ArrowUp wraps to Outer 3
    outer1.dispatchEvent({ type: 'keydown', key: 'ArrowUp' });
    assert.equal(document.activeElement === outer3, true, 'ArrowUp on first header must wrap to last enabled');

    // Home / End
    outer3.dispatchEvent({ type: 'keydown', key: 'Home' });
    assert.equal(document.activeElement === outer1, true);
    outer1.dispatchEvent({ type: 'keydown', key: 'End' });
    assert.equal(document.activeElement === outer3, true);

    // Modifier combo Ctrl+Home must NOT move focus
    outer3.dispatchEvent({ type: 'keydown', key: 'Home', ctrlKey: true });
    assert.equal(document.activeElement === outer3, true);

    // Nested Inner accordion navigates only within its own headers
    inner1.focus();
    inner1.dispatchEvent({ type: 'keydown', key: 'ArrowDown' });
    assert.equal(document.activeElement === inner2, true, 'Inner ArrowDown must stay within inner accordion');
    inner2.dispatchEvent({ type: 'keydown', key: 'ArrowDown' });
    assert.equal(document.activeElement === inner1, true, 'Inner ArrowDown must wrap within inner accordion');

    render(null, host);
  });
});

// ---------------------------------------------------------------------------
// 10. Overlay Escape isolation + NcMenu roving tabindex & first-letter typeahead
//     Upstream: angular/components#22694, #34071, #34201
// ---------------------------------------------------------------------------

test('Overlays & NcMenu: Escape in nested Autocomplete/Datepicker stops at child overlay without closing parent Popover, and NcMenu supports typeahead + tabindex=-1 (angular#22694, #34071, #34201)', async () => {
  await withMockDOM(async ({ document }) => {
    const host = document.createElement('div');
    document.body.appendChild(host);

    // 1. NcAutocomplete inside NcPopover: Escape closes autocomplete list first, keeping popover open
    render(
      h(NcPopover, {
        defaultOpen: true,
        title: 'Quick Filter',
        trigger: h('button', { type: 'button', class: 'pop-btn' }, 'Filter'),
        content: h(NcAutocomplete, {
          options: ['Alpha', 'Beta'],
          openOnFocus: true,
        }),
      }),
      host,
    );

    const acInput = host.querySelector('input[role="combobox"]');
    acInput.dispatchEvent({ type: 'focus' });
    await flush();
    assert.ok(host.querySelector('.nc-autocomplete-panel'), 'Autocomplete listbox should open on focus');
    assert.ok(host.querySelector('.nc-popover-panel'), 'Parent popover should be open');

    // First Escape closes only the autocomplete panel (does not close parent popover!)
    acInput.dispatchEvent({ type: 'keydown', key: 'Escape' });
    await flush();
    assert.equal(host.querySelector('.nc-autocomplete-panel'), null, 'First Escape must close autocomplete panel');
    assert.ok(host.querySelector('.nc-popover-panel'), 'First Escape inside open autocomplete must NOT close enclosing popover');

    // Second Escape (now autocomplete is closed) bubbles up and closes parent popover (angular#34201)
    acInput.dispatchEvent({ type: 'keydown', key: 'Escape' });
    await flush();
    assert.equal(host.querySelector('.nc-popover-panel'), null, 'Second Escape when autocomplete is closed must close parent popover');

    // 2. Non-editable NcDatepicker inside NcPopover: Escape closes datepicker panel first
    render(null, host);
    render(
      h(NcPopover, {
        defaultOpen: true,
        title: 'Schedule',
        trigger: h('button', { type: 'button' }, 'Schedule'),
        content: h(NcDatepicker, { editable: false }),
      }),
      host,
    );
    const dpTrigger = host.querySelector('.nc-datepicker-trigger');
    dpTrigger.dispatchEvent({ type: 'click' });
    await flush();
    assert.ok(host.querySelector('.nc-datepicker-panel'));
    dpTrigger.dispatchEvent({ type: 'keydown', key: 'Escape' });
    await flush();
    assert.equal(host.querySelector('.nc-datepicker-panel'), null, 'First Escape closes datepicker panel');
    assert.ok(host.querySelector('.nc-popover-panel'), 'First Escape on open non-editable datepicker trigger must NOT close parent popover');

    // 3. NcMenu: menuitems use tabindex="-1" and support first-letter typeahead skipping disabled items
    render(
      h(NcMenu, {
        trigger: h(NcButton, { size: 'sm' }, 'Actions'),
        items: [
          { label: 'Archive' },
          { label: 'Delete', disabled: true },
          { label: 'Duplicate' },
          { label: 'Download' },
        ],
      }),
      host,
    );
    host.querySelector('.nc-menu-trigger').dispatchEvent({ type: 'click' });
    await flush();
    const menuPanel = host.querySelector('.nc-menu-panel');
    const items = menuPanel.querySelectorAll('button[role="menuitem"]');
    for (const item of items) {
      assert.equal(item.getAttribute('tabindex'), '-1', 'Menu items must have tabindex="-1" per WAI-ARIA menu pattern');
    }

    items[0].focus();
    // Typing 'd' skips disabled "Delete" and focuses "Duplicate"
    menuPanel.dispatchEvent({ type: 'keydown', key: 'd' });
    assert.equal(document.activeElement === items[2], true, 'Typeahead "d" must skip disabled Delete and focus Duplicate');
    // Typing 'd' again cycles to "Download"
    menuPanel.dispatchEvent({ type: 'keydown', key: 'd' });
    assert.equal(document.activeElement === items[3], true, 'Second typeahead "d" must cycle to Download');

    // 4. NcTooltip document Escape respects e.defaultPrevented
    render(h(NcTooltip, { text: 'Helpful tip' }, h('button', { type: 'button', class: 'tip-btn' }, 'Hover')), host);
    const tipHost = host.querySelector('.nc-tooltip-host');
    tipHost.dispatchEvent({ type: 'mouseenter' });
    await flush();
    assert.ok(host.querySelector('.nc-tooltip-bubble'));
    document.dispatchEvent({ type: 'keydown', key: 'Escape', defaultPrevented: true });
    await flush();
    assert.ok(host.querySelector('.nc-tooltip-bubble'), 'Tooltip must ignore already-handled (defaultPrevented) Escape');

    render(null, host);
  });
});

// ---------------------------------------------------------------------------
// 11. NcDatepicker year/month keyboard navigation & NcStepper linear aria-disabled
//     Upstream: angular/components#25564, #23521; microsoft/fluentui#34679
// ---------------------------------------------------------------------------

test('NcDatepicker & NcStepper: Shift+PageUp/Down & month/year grid arrow nav (angular#25564, fluentui#34679) and linear stepper aria-disabled (angular#23521)', async () => {
  await withMockDOM(async ({ document }) => {
    const host = document.createElement('div');
    document.body.appendChild(host);

    // 1. NcDatepicker Shift+PageUp/PageDown + month/year grid keyboard nav
    render(h(NcDatepicker, { value: '2026-06-15' }), host);
    host.querySelector('.nc-datepicker-trigger').dispatchEvent({ type: 'click' });
    await flush();

    const dayGrid = host.querySelector('.nc-datepicker-days');
    const headerBtn = () => host.querySelector('.nc-datepicker-month-label');
    assert.ok(headerBtn().textContent.includes('2026'));

    dayGrid.dispatchEvent({ type: 'keydown', key: 'PageDown', shiftKey: true });
    await flush();
    assert.ok(headerBtn().textContent.includes('2027'), 'Shift+PageDown must advance view by 1 year');

    dayGrid.dispatchEvent({ type: 'keydown', key: 'PageUp', shiftKey: true });
    await flush();
    assert.ok(headerBtn().textContent.includes('2026'), 'Shift+PageUp must move view back by 1 year');

    // Switch to months view -> arrow keys move focus across months
    headerBtn().dispatchEvent({ type: 'click' });
    await flush();
    const monthCells = host.querySelectorAll('.nc-datepicker-month-cell');
    assert.equal(monthCells.length, 12);
    monthCells[0].focus(); // Jan
    monthCells[0].dispatchEvent({ type: 'keydown', key: 'ArrowRight' });
    await flush();
    assert.equal(document.activeElement === host.querySelectorAll('.nc-datepicker-month-cell')[1], true, 'ArrowRight in month grid moves Jan -> Feb');
    document.activeElement.dispatchEvent({ type: 'keydown', key: 'ArrowDown' });
    await flush();
    assert.equal(document.activeElement === host.querySelectorAll('.nc-datepicker-month-cell')[5], true, 'ArrowDown in 4-col month grid moves Feb -> Jun');

    // Modifier shortcuts (Alt+ArrowLeft, Ctrl+Home) must NOT be hijacked in month grid
    let modPrevented = false;
    document.activeElement.dispatchEvent({
      type: 'keydown',
      key: 'ArrowLeft',
      altKey: true,
      preventDefault() {
        modPrevented = true;
      },
    });
    assert.equal(modPrevented, false, 'Alt+ArrowLeft must not call preventDefault in month grid');
    assert.equal(document.activeElement === host.querySelectorAll('.nc-datepicker-month-cell')[5], true);

    // Switch to years view -> arrow keys move focus across years
    headerBtn().dispatchEvent({ type: 'click' });
    await flush();
    const yearCells = host.querySelectorAll('.nc-datepicker-year-cell');
    assert.equal(yearCells.length, 12);
    yearCells[0].focus();
    yearCells[0].dispatchEvent({ type: 'keydown', key: 'ArrowRight' });
    await flush();
    assert.equal(document.activeElement === host.querySelectorAll('.nc-datepicker-year-cell')[1], true, 'ArrowRight in year grid moves to next year');
    document.activeElement.dispatchEvent({ type: 'keydown', key: 'End' });
    await flush();
    assert.equal(document.activeElement === host.querySelectorAll('.nc-datepicker-year-cell')[11], true, 'End in year grid moves to last year in view');

    // Modifier shortcuts (Ctrl+Home, Meta+ArrowLeft) must NOT be hijacked in year grid
    modPrevented = false;
    document.activeElement.dispatchEvent({
      type: 'keydown',
      key: 'Home',
      ctrlKey: true,
      preventDefault() {
        modPrevented = true;
      },
    });
    assert.equal(modPrevented, false, 'Ctrl+Home must not call preventDefault in year grid');
    assert.equal(document.activeElement === host.querySelectorAll('.nc-datepicker-year-cell')[11], true);

    // 2. NcStepper linear mode updates aria-disabled properly (angular/components#23521)
    const active = signal(0);
    render(
      h(() =>
        h(NcStepper, {
          steps: [{ title: 'One' }, { title: 'Two' }, { title: 'Three' }],
          activeStep: active,
          clickable: true,
          linear: true,
        }),
      ),
      host,
    );
    let triggers = host.querySelectorAll('.nc-step-trigger');
    assert.equal(triggers.length, 3);
    assert.equal(triggers[0].getAttribute('aria-disabled'), null, 'Step 0 is reachable');
    assert.equal(triggers[1].getAttribute('aria-disabled'), null, 'Step 1 is reachable');
    assert.equal(triggers[2].getAttribute('aria-disabled'), 'true', 'Unreachable linear step 2 must have aria-disabled="true"');

    // Advance to step 1 -> step 2 unlocks and clears aria-disabled
    active.value = 1;
    await flush();
    triggers = host.querySelectorAll('.nc-step-trigger');
    assert.equal(triggers[2].getAttribute('aria-disabled'), null, 'Unlocked linear step 2 must clear aria-disabled');

    render(null, host);
  });
});

// ---------------------------------------------------------------------------
// 12. M-21: WHCM (@media (forced-colors: active)) !important precedence over
//     higher-specificity components.css variant/status/hover selectors while
//     keeping disabled GrayText/ButtonFace overrides intact
// ---------------------------------------------------------------------------

test('styles (M-21): WHCM forced-colors rules use !important to beat higher-specificity components.css selectors while preserving disabled overrides', () => {
  const { bridgeCss, bundleCss } = readStyles();

  /**
   * Parse top-level `selector { declarations }` blocks inside an already-extracted media body.
   * @param {string} body
   */
  function parseRules(body) {
    /** @type {Array<{ selector: string, decls: string, index: number }>} */
    const rules = [];
    const re = /([^{}]+)\{([^{}]*)\}/g;
    let m;
    let idx = 0;
    while ((m = re.exec(body)) !== null) {
      rules.push({
        selector: m[1].trim().replace(/\s+/g, ' '),
        decls: m[2].trim(),
        index: idx++,
      });
    }
    return rules;
  }

  for (const [label, css] of [
    ['bridge.css', bridgeCss],
    ['nulweld-styles.css', bundleCss],
  ]) {
    const hcBody = extractMediaBlocks(css, '@media (forced-colors: active)');
    const rules = parseRules(hcBody);
    const findRule = (substr) => rules.find((r) => r.selector.includes(substr));

    // 1. Buttons: beats [ncButton].nc-button-filled / .nc-button-ghost, and disabled overrides base
    const btnBase = findRule('[ncButton]');
    const btnDisabled = findRule('[ncButton]:disabled');
    assert.ok(btnBase && btnDisabled, `${label}: button base and disabled WHCM rules required`);
    assert.match(btnBase.decls, /border:\s*1px solid ButtonBorder\s*!important/, `${label}: [ncButton] border needs !important`);
    assert.ok(btnDisabled.index > btnBase.index, `${label}: disabled button rule must follow [ncButton]`);
    assert.match(btnDisabled.decls, /border-color:\s*GrayText\s*!important/, `${label}: disabled button border-color needs !important`);
    assert.match(btnDisabled.decls, /color:\s*GrayText\s*!important/, `${label}: disabled button color needs !important`);
    assert.match(btnDisabled.decls, /background:\s*ButtonFace\s*!important/, `${label}: disabled button background needs ButtonFace !important`);

    // 2. Toggle: beats hovered .nc-toggle:not(.nc-toggle-disabled)...:hover .nc-toggle-track, disabled overrides checked
    const toggleTrack = rules.find((r) => r.selector === '.nc-toggle-track');
    const toggleThumb = rules.find((r) => r.selector === '.nc-toggle-thumb');
    const toggleCheckedTrack = rules.find((r) => r.selector === '.nc-toggle-checked .nc-toggle-track');
    const toggleCheckedThumb = rules.find((r) => r.selector === '.nc-toggle-checked .nc-toggle-thumb');
    const toggleDisabledTrack = findRule('.nc-toggle-disabled.nc-toggle-checked .nc-toggle-track');
    const toggleDisabledThumb = findRule('.nc-toggle-disabled.nc-toggle-checked .nc-toggle-thumb');
    assert.ok(toggleTrack && toggleThumb && toggleCheckedTrack && toggleCheckedThumb && toggleDisabledTrack && toggleDisabledThumb);
    assert.match(toggleTrack.decls, /border:\s*1px solid ButtonBorder\s*!important/);
    assert.match(toggleTrack.decls, /background:\s*Canvas\s*!important/);
    assert.match(toggleThumb.decls, /background:\s*ButtonText\s*!important/);
    assert.match(toggleCheckedTrack.decls, /background:\s*Highlight\s*!important/);
    assert.match(toggleCheckedTrack.decls, /border-color:\s*Highlight\s*!important/);
    assert.match(toggleCheckedThumb.decls, /background:\s*HighlightText\s*!important/);
    assert.ok(toggleDisabledTrack.index > toggleCheckedTrack.index);
    assert.match(toggleDisabledTrack.decls, /background:\s*Canvas\s*!important/);
    assert.match(toggleDisabledTrack.decls, /border-color:\s*GrayText\s*!important/);
    assert.match(toggleDisabledTrack.decls, /color:\s*GrayText\s*!important/);
    assert.ok(toggleDisabledThumb.index > toggleCheckedThumb.index);
    assert.match(toggleDisabledThumb.decls, /background:\s*GrayText\s*!important/);

    // 3. Checkbox & Radio: beats status/hover selectors, disabled overrides checked/indeterminate
    const cbBase = findRule('.nc-checkbox-box');
    const cbChecked = findRule('.nc-checkbox.nc-checkbox-checked .nc-checkbox-box');
    const cbDisabled = findRule('.nc-checkbox.nc-checkbox-disabled.nc-checkbox-checked .nc-checkbox-box');
    const radioDot = rules.find((r) => r.selector === '.nc-radio-button-checked .nc-radio-button-dot');
    const radioDotDisabled = rules.find((r) => r.selector === '.nc-radio-button-disabled.nc-radio-button-checked .nc-radio-button-dot');
    assert.ok(cbBase && cbChecked && cbDisabled && radioDot && radioDotDisabled);
    assert.match(cbBase.decls, /border-color:\s*ButtonBorder\s*!important/);
    assert.match(cbBase.decls, /background:\s*Canvas\s*!important/);
    assert.match(cbChecked.decls, /background:\s*Highlight\s*!important/);
    assert.match(cbChecked.decls, /border-color:\s*Highlight\s*!important/);
    assert.match(cbChecked.decls, /color:\s*HighlightText\s*!important/);
    assert.ok(cbDisabled.index > cbChecked.index);
    assert.match(cbDisabled.decls, /background:\s*Canvas\s*!important/);
    assert.match(cbDisabled.decls, /border-color:\s*GrayText\s*!important/);
    assert.match(cbDisabled.decls, /color:\s*GrayText\s*!important/);
    assert.match(radioDot.decls, /background:\s*HighlightText\s*!important/);
    assert.ok(radioDotDisabled.index > radioDot.index);
    assert.match(radioDotDisabled.decls, /background:\s*GrayText\s*!important/);

    // 4. Slider: beats .nc-slider-{success,warning,danger} .nc-slider-fill, disabled overrides active
    const sliderTrack = rules.find((r) => r.selector === '.nc-slider-track');
    const sliderFill = rules.find((r) => r.selector === '.nc-slider-fill');
    const sliderTick = rules.find((r) => r.selector === '.nc-slider-tick');
    const sliderTickActive = rules.find((r) => r.selector === '.nc-slider-tick.nc-slider-tick-active');
    const sliderDisabled = findRule('.nc-slider.nc-slider-disabled .nc-slider-fill');
    assert.ok(sliderTrack && sliderFill && sliderTick && sliderTickActive && sliderDisabled);
    assert.match(sliderTrack.decls, /border:\s*1px solid ButtonBorder\s*!important/);
    assert.match(sliderTrack.decls, /background:\s*Canvas\s*!important/);
    assert.match(sliderFill.decls, /background:\s*Highlight\s*!important/);
    assert.match(sliderTick.decls, /border:\s*1px solid CanvasText\s*!important/);
    assert.match(sliderTick.decls, /background:\s*Canvas\s*!important/);
    assert.match(sliderTickActive.decls, /background:\s*Highlight\s*!important/);
    assert.match(sliderTickActive.decls, /border-color:\s*Highlight\s*!important/);
    assert.ok(sliderDisabled.index > sliderTickActive.index);
    assert.match(sliderDisabled.decls, /background:\s*GrayText\s*!important/);
    assert.match(sliderDisabled.decls, /border-color:\s*GrayText\s*!important/);

    // 5. Progress bar: beats .nc-progress-bar-striped .nc-progress-bar-fill
    const pbTrack = rules.find((r) => r.selector === '.nc-progress-bar-track');
    const pbFill = rules.find((r) => r.selector === '.nc-progress-bar-fill');
    assert.ok(pbTrack && pbFill);
    assert.match(pbTrack.decls, /border:\s*1px solid CanvasText\s*!important/);
    assert.match(pbTrack.decls, /background:\s*Canvas\s*!important/);
    assert.match(pbFill.decls, /background:\s*Highlight\s*!important/);

    // 6. Tabs: beats .nc-tabs-tab-active.nc-tabs-tab-{primary,success,warning,danger,info}, disabled overrides active
    const tabActive = rules.find((r) => r.selector === '.nc-tabs-tab-active');
    const tabDisabled = rules.find((r) => r.selector === '.nc-tabs-tab-active.nc-tabs-tab-disabled');
    assert.ok(tabActive && tabDisabled);
    assert.match(tabActive.decls, /border-bottom-color:\s*Highlight\s*!important/);
    assert.match(tabActive.decls, /color:\s*Highlight\s*!important/);
    assert.ok(tabDisabled.index > tabActive.index);
    assert.match(tabDisabled.decls, /border-bottom-color:\s*GrayText\s*!important/);
    assert.match(tabDisabled.decls, /color:\s*GrayText\s*!important/);
  }
});

// ---------------------------------------------------------------------------
// 13. M-22: Nested-overlay Escape isolation in NcMenu trigger, NcPopover host,
//     and NcTooltip host
// ---------------------------------------------------------------------------

test('Overlays (M-22): NcMenu trigger Escape stops propagation inside NcPopover, and NcPopover/NcTooltip hosts respect defaultPrevented Escape', async () => {
  await withMockDOM(async ({ document }) => {
    const host = document.createElement('div');
    document.body.appendChild(host);

    // 1. NcMenu nested inside NcPopover: Escape on .nc-menu-trigger closes ONLY inner menu
    render(
      h(NcPopover, {
        defaultOpen: true,
        title: 'Row Actions',
        trigger: h('button', { type: 'button', class: 'outer-pop-trigger' }, 'Open Popover'),
        content: h(NcMenu, {
          trigger: h('button', { type: 'button', class: 'inner-menu-trigger-btn' }, 'More'),
          items: [{ label: 'Edit' }, { label: 'Delete' }],
        }),
      }),
      host,
    );

    assert.ok(host.querySelector('.nc-popover-panel'), 'Outer popover must start open');
    const innerMenuBtn = host.querySelector('.inner-menu-trigger-btn');
    innerMenuBtn.dispatchEvent({ type: 'click' });
    await flush();
    assert.ok(host.querySelector('.nc-menu-panel'), 'Inner menu must open on trigger click');

    // First Escape pressed on inner menu trigger closes ONLY the inner menu (not outer popover)
    innerMenuBtn.dispatchEvent({ type: 'keydown', key: 'Escape' });
    await flush();
    assert.equal(host.querySelector('.nc-menu-panel'), null, 'First Escape on menu trigger must close inner menu');
    assert.ok(
      host.querySelector('.nc-popover-panel'),
      'First Escape on open NcMenu trigger must stopPropagation so enclosing NcPopover stays open',
    );

    // Second Escape (now inner menu is closed) bubbles to enclosing NcPopover and closes it
    innerMenuBtn.dispatchEvent({ type: 'keydown', key: 'Escape' });
    await flush();
    assert.equal(
      host.querySelector('.nc-popover-panel'),
      null,
      'Second Escape when inner menu is closed must bubble and close enclosing NcPopover',
    );

    // 2. NcPopover host handleHostKeyDown respects ev.defaultPrevented from child OR userOnKeyDown
    render(null, host);
    render(
      h(NcPopover, {
        defaultOpen: true,
        title: 'Custom Esc Child',
        trigger: h('button', { type: 'button' }, 'Open'),
        content: h(
          'button',
          {
            type: 'button',
            class: 'prevent-only-btn',
            onKeyDown: (e) => {
              if (e.key === 'Escape') e.preventDefault();
            },
          },
          'Prevent Only',
        ),
      }),
      host,
    );
    assert.ok(host.querySelector('.nc-popover-panel'));
    host.querySelector('.prevent-only-btn').dispatchEvent({ type: 'keydown', key: 'Escape' });
    await flush();
    assert.ok(
      host.querySelector('.nc-popover-panel'),
      'NcPopover handleHostKeyDown must not close when child already called e.preventDefault()',
    );

    render(null, host);
    render(
      h(NcPopover, {
        defaultOpen: true,
        title: 'User OnKeyDown Guard',
        trigger: h('button', { type: 'button' }, 'Open'),
        onKeyDown: (e) => {
          if (e.key === 'Escape') e.preventDefault();
        },
        content: h('button', { type: 'button', class: 'plain-child-btn' }, 'Child'),
      }),
      host,
    );
    assert.ok(host.querySelector('.nc-popover-panel'));
    host.querySelector('.plain-child-btn').dispatchEvent({ type: 'keydown', key: 'Escape' });
    await flush();
    assert.ok(
      host.querySelector('.nc-popover-panel'),
      'NcPopover handleHostKeyDown must not close when userOnKeyDown called e.preventDefault()',
    );

    // 3. NcTooltip host handleKeyDown respects e.defaultPrevented from child widget
    render(null, host);
    render(
      h(
        NcTooltip,
        { text: 'Action Tooltip' },
        h(
          'button',
          {
            type: 'button',
            class: 'tooltip-inner-btn',
            onKeyDown: (e) => {
              if (e.key === 'Escape') e.preventDefault();
            },
          },
          'Child',
        ),
      ),
      host,
    );
    const tipHost = host.querySelector('.nc-tooltip-host');
    tipHost.dispatchEvent({ type: 'mouseenter' });
    await flush();
    assert.ok(host.querySelector('.nc-tooltip-bubble'), 'Tooltip must be visible on mouseenter');

    host.querySelector('.tooltip-inner-btn').dispatchEvent({ type: 'keydown', key: 'Escape' });
    await flush();
    assert.ok(
      host.querySelector('.nc-tooltip-bubble'),
      'NcTooltip handleKeyDown must ignore Escape when child already called e.preventDefault()',
    );

    // Un-prevented Escape on host still dismisses tooltip cleanly
    tipHost.dispatchEvent({ type: 'keydown', key: 'Escape' });
    await flush();
    assert.equal(host.querySelector('.nc-tooltip-bubble'), null, 'Un-prevented Escape on tooltip host must dismiss tooltip');

    render(null, host);
  });
});

// ---------------------------------------------------------------------------
// 14. H-8: WHCM cascade completeness — explicit striped progress override,
//     overlay borders, focus-visible outline-offset, and verification against
//     competing higher-specificity rules in components.css & bridge.css
// ---------------------------------------------------------------------------

test('styles (H-8): WHCM rules override striped progress background-image, overlay borders, focus outlines, and all higher-specificity non-WHCM rules in @layer nc.components', () => {
  const { bridgeCss, bundleCss } = readStyles();
  const componentsCss = fs.readFileSync(path.join(STYLES_DIR, 'components.css'), 'utf8');

  for (const [label, css] of [
    ['bridge.css', bridgeCss],
    ['nulweld-styles.css', bundleCss],
  ]) {
    const hcBody = extractMediaBlocks(css, '@media (forced-colors: active)');

    // Striped progress bar gradient must be cleared explicitly alongside Highlight fill
    const pbFillMatch = hcBody.match(/\.nc-progress-bar-fill\s*\{([^}]*)\}/);
    assert.ok(pbFillMatch, `${label}: .nc-progress-bar-fill rule missing in WHCM`);
    assert.match(pbFillMatch[1], /background:\s*Highlight\s*!important/, `${label}: .nc-progress-bar-fill needs Highlight !important`);
    assert.match(pbFillMatch[1], /background-image:\s*none\s*!important/, `${label}: .nc-progress-bar-fill must clear striped gradient via background-image: none !important`);

    // Overlay panels (including dialog.nc-drawer-right .nc-drawer-panel) need CanvasText border !important
    const overlayMatch = hcBody.match(/\.nc-dialog,[\s\S]*?\.nc-toast\s*\{([^}]*)\}/);
    assert.ok(overlayMatch, `${label}: overlay panel border rule missing in WHCM`);
    assert.match(overlayMatch[1], /border:\s*1px solid CanvasText\s*!important/, `${label}: overlay border needs !important`);

    // Focus-visible outlines need !important on both outline and outline-offset:
    // +2px on standard controls, -2px inset on clickable rows and menu items (L-16)
    const focusMatch = hcBody.match(
      /\[ncButton\]:focus-visible,[\s\S]*?\.nc-radio-button:focus-visible \.nc-radio-button-control\s*\{([^}]*)\}/,
    );
    assert.ok(focusMatch, `${label}: focus-visible rule missing in WHCM`);
    assert.match(focusMatch[1], /outline:\s*2px solid Highlight\s*!important/, `${label}: focus-visible outline needs !important`);
    assert.match(focusMatch[1], /outline-offset:\s*2px\s*!important/, `${label}: focus-visible outline-offset needs !important`);

    const insetFocusMatch = hcBody.match(
      /\.nc-row-clickable:focus-visible,\s*\.nc-menu-item-btn:focus-visible\s*\{([^}]*)\}/,
    );
    assert.ok(insetFocusMatch, `${label}: inset WHCM focus-visible rule for rows & menu items missing`);
    assert.match(insetFocusMatch[1], /outline:\s*2px solid Highlight\s*!important/, `${label}: inset focus-visible outline needs !important`);
    assert.match(insetFocusMatch[1], /outline-offset:\s*-2px\s*!important/, `${label}: rows & menu items need inset -2px outline-offset in WHCM`);

    // Disabled checkbox/radio/slider controls must not double-dim GrayText via opacity < 1 in WHCM (L-16)
    const disabledOpacityMatch = hcBody.match(
      /\.nc-checkbox\.nc-checkbox-disabled,\s*\.nc-radio-button-disabled,\s*\.nc-slider\.nc-slider-disabled\s*\{([^}]*)\}/,
    );
    assert.ok(disabledOpacityMatch, `${label}: disabled checkbox/radio/slider opacity override missing in WHCM`);
    assert.match(disabledOpacityMatch[1], /opacity:\s*1\s*!important/, `${label}: disabled checkbox/radio/slider need opacity: 1 !important in WHCM`);
  }

  // Verify competing higher-specificity non-WHCM rules in components.css / bridge.css
  // remain non-!important so WHCM !important overrides always win in @layer nc.components
  const preWhcmBridge = bridgeCss.slice(0, bridgeCss.indexOf('@media (forced-colors: active)'));
  const nonWhcmCss = `${componentsCss}\n${preWhcmBridge}`;
  const competingSelectors = [
    '[ncButton].nc-button-filled',
    '[ncButton].nc-button-ghost',
    '.nc-theme-dark .nc-navbar.nc-navbar-color-primary [ncButton].nc-button-ghost',
    '.nc-toggle:not(.nc-toggle-disabled).nc-toggle-checked:hover .nc-toggle-track',
    '.nc-checkbox.nc-checkbox-checked:not(.nc-checkbox-disabled):hover .nc-checkbox-box',
    '.nc-checkbox.nc-checkbox-danger.nc-checkbox-checked .nc-checkbox-box',
    '.nc-slider-danger .nc-slider-fill',
    '.nc-progress-bar-striped .nc-progress-bar-fill',
    '.nc-tabs-tab-active.nc-tabs-tab-danger',
    'dialog.nc-drawer-right .nc-drawer-panel',
  ];

  const ruleRe = /([^{}@]+)\{([^{}]*)\}/g;
  /** @type {Array<{ selector: string, decls: string }>} */
  const nonWhcmRules = [];
  let match;
  while ((match = ruleRe.exec(nonWhcmCss)) !== null) {
    nonWhcmRules.push({
      selector: match[1].trim().replace(/\s+/g, ' '),
      decls: match[2],
    });
  }

  for (const sel of competingSelectors) {
    const matching = nonWhcmRules.filter((r) =>
      r.selector.split(',').some((part) => part.trim() === sel),
    );
    assert.ok(matching.length > 0, `Expected competing selector "${sel}" to exist in components.css/bridge.css`);
    for (const rule of matching) {
      assert.equal(
        rule.decls.includes('!important'),
        false,
        `Competing non-WHCM rule "${sel}" must not use !important so WHCM rules win the cascade`,
      );
    }
  }
});

// ---------------------------------------------------------------------------
// 15. M-23: NcDialogItem & NcDrawer preserve trigger focus restoration even
//     when a child component focuses an input inside afterViewInit()
// ---------------------------------------------------------------------------

test('NcDialogHost & NcDrawer (M-23): capture trigger focus before child afterViewInit() autofocus runs', async () => {
  class AutoFocusChild extends Component {
    /** @type {{ current: any }} */
    inputRef = { current: null };

    afterViewInit() {
      if (this.inputRef.current && typeof this.inputRef.current.focus === 'function') {
        this.inputRef.current.focus();
      }
    }

    render() {
      return h('input', {
        ref: this.inputRef,
        type: 'text',
        class: (this.props && this.props.inputClass) || 'autofocus-input',
      });
    }
  }

  await withMockDOM(async ({ document }) => {
    const host = document.createElement('div');
    document.body.appendChild(host);

    // 1. NcDialogItem with child focusing an input in afterViewInit()
    const svc = createDialogService();
    render(
      h(() =>
        h(
          'div',
          null,
          h('button', { type: 'button', class: 'dialog-trigger' }, 'Open Dialog'),
          h(NcDialogHost, { service: svc }),
        ),
      ),
      host,
    );

    const dialogTrigger = host.querySelector('.dialog-trigger');
    dialogTrigger.focus();
    assert.equal(document.activeElement === dialogTrigger, true);

    const dlgRef = svc.open({
      title: 'Autofocus Modal',
      content: h(AutoFocusChild, { inputClass: 'dlg-autofocus-input' }),
    });
    await flush();

    const dlgInput = host.querySelector('.dlg-autofocus-input');
    assert.ok(dlgInput, 'Autofocus child input must mount inside dialog');
    assert.equal(
      document.activeElement === dlgInput,
      true,
      'Child afterViewInit() must have moved focus into the modal before NcDialogItem.afterViewInit()',
    );

    dlgRef.close();
    await flush();
    assert.equal(
      document.activeElement === dialogTrigger,
      true,
      'Closing NcDialogItem must still restore focus to trigger button captured in onInit()',
    );

    // 2. NcDrawer with child focusing an input in afterViewInit(), plus re-open & no-initial-focus guard
    const drawerOpen = signal(false);
    const drawerTitle = signal('Initial Drawer');
    render(
      h(() =>
        h(
          'div',
          null,
          h('button', { type: 'button', class: 'drawer-trigger-1' }, 'Open Drawer 1'),
          h('button', { type: 'button', class: 'drawer-trigger-2' }, 'Open Drawer 2'),
          h(
            NcDrawer,
            { open: drawerOpen, title: drawerTitle.value, onClose: () => (drawerOpen.value = false) },
            h(AutoFocusChild, { inputClass: 'drawer-autofocus-input' }),
          ),
        ),
      ),
      host,
    );

    const trigger1 = host.querySelector('.drawer-trigger-1');
    const trigger2 = host.querySelector('.drawer-trigger-2');
    trigger1.focus();
    assert.equal(document.activeElement === trigger1, true);

    drawerOpen.value = true;
    await flush();

    const drawerInput = host.querySelector('.drawer-autofocus-input');
    assert.ok(drawerInput, 'Autofocus child input must mount inside drawer');
    assert.equal(
      document.activeElement === drawerInput,
      true,
      'Child afterViewInit() must have focused drawer input prior to NcDrawer.afterViewChecked()',
    );

    drawerOpen.value = false;
    await flush();
    assert.equal(
      document.activeElement === trigger1,
      true,
      'Closing NcDrawer must restore focus to trigger 1 captured during open render()',
    );

    // Re-open from a different trigger -> captures and restores trigger 2
    trigger2.focus();
    drawerOpen.value = true;
    await flush();
    assert.equal(document.activeElement === host.querySelector('.drawer-autofocus-input'), true);
    drawerOpen.value = false;
    await flush();
    assert.equal(
      document.activeElement === trigger2,
      true,
      'Second NcDrawer open/close cycle must restore focus to trigger 2',
    );

    // Open with NO activeElement, focus child, then re-render while open -> must NOT capture inner element as _previousFocus
    trigger2.blur();
    assert.equal(document.activeElement, null);
    drawerOpen.value = true;
    await flush();
    const innerInput = host.querySelector('.drawer-autofocus-input');
    assert.equal(document.activeElement === innerInput, true);

    // Trigger re-render while drawer is already open
    drawerTitle.value = 'Updated Drawer Title';
    await flush();

    let innerFocusCallsAfterClose = 0;
    const origInnerFocus = innerInput.focus.bind(innerInput);
    innerInput.focus = () => {
      innerFocusCallsAfterClose++;
      origInnerFocus();
    };

    drawerOpen.value = false;
    await flush();
    assert.equal(
      innerFocusCallsAfterClose,
      0,
      'Re-rendering open NcDrawer must ignore elements inside dialogRef when capturing _previousFocus',
    );

    render(null, host);
  });
});

// ---------------------------------------------------------------------------
// 16. L-10: NcStepper sets role="button" alongside aria-disabled="true" on
//     non-clickable step <div>s when clickable=true (valid ARIA, preserves button count)
// ---------------------------------------------------------------------------

test('NcStepper (L-10): sets role="button" alongside aria-disabled="true" on disabled/unreachable step <div>s without altering button count or non-clickable steppers', async () => {
  await withMockDOM(async ({ document }) => {
    const host = document.createElement('div');
    document.body.appendChild(host);

    // 1. Clickable + linear + explicit disabled step
    const active = signal(0);
    render(
      h(() =>
        h(NcStepper, {
          steps: [
            { title: 'Step 1' },
            { title: 'Step 2', disabled: true },
            { title: 'Step 3' },
          ],
          activeStep: active,
          clickable: true,
          linear: true,
        }),
      ),
      host,
    );

    const triggers = host.querySelectorAll('.nc-step-trigger');
    const nativeButtons = host.querySelectorAll('button.nc-step-trigger');
    assert.equal(triggers.length, 3);
    assert.equal(nativeButtons.length, 1, 'Only step 0 is an active native <button>');

    // Step 0: native <button>
    assert.equal(triggers[0].localName, 'button');
    assert.equal(triggers[0].getAttribute('role'), null);
    assert.equal(triggers[0].getAttribute('aria-disabled'), null);

    // Step 1 (disabled) and Step 2 (unreachable linear): <div> with role="button" + aria-disabled="true"
    for (const idx of [1, 2]) {
      assert.equal(triggers[idx].localName, 'div');
      assert.equal(triggers[idx].getAttribute('role'), 'button', `Step ${idx} <div> with aria-disabled must expose role="button"`);
      assert.equal(triggers[idx].getAttribute('aria-disabled'), 'true');
    }

    // 2. Non-clickable display stepper: no role="button" and no aria-disabled
    render(
      h(NcStepper, {
        steps: [{ title: 'A' }, { title: 'B', disabled: true }],
        activeStep: 0,
        clickable: false,
      }),
      host,
    );
    const readonlyTriggers = host.querySelectorAll('.nc-step-trigger');
    for (const el of readonlyTriggers) {
      assert.equal(el.localName, 'div');
      assert.equal(el.getAttribute('role'), null, 'Non-clickable stepper <div> must not get role="button"');
      assert.equal(el.getAttribute('aria-disabled'), null, 'Non-clickable stepper <div> must not get aria-disabled');
    }

    render(null, host);
  });
});

// ---------------------------------------------------------------------------
// 17. L-11: NcSlider uses step="any" + step/max snapping & keyboard stepping
//     when (max - min) is not evenly divisible by step so max=100% is reachable
// ---------------------------------------------------------------------------

test('NcSlider (L-11): makes non-step-divisible max genuinely reachable via step="any", drag snapping, and Arrow/Home/End/PageUp/PageDown/RTL keys', async () => {
  // 1. Evenly divisible ranges keep their numeric step attribute (including float-drift 0..0.3 step 0.1)
  const divIntHtml = renderToString(h(NcSlider, { min: 0, max: 100, step: 20, value: 40 }));
  assert.match(divIntHtml, /\bstep="20"/, 'Evenly divisible integer range must keep numeric step="20"');
  const divDecHtml = renderToString(h(NcSlider, { min: 0, max: 0.3, step: 0.1, value: 0.2 }));
  assert.match(divDecHtml, /\bstep="0\.1"/, 'Evenly divisible decimal range (0..0.3 step 0.1) must keep numeric step="0.1"');

  // 2. Non-divisible range (min=0, max=10, step=3) uses step="any" so native <input type="range"> can reach max=10
  const nonDivHtml = renderToString(h(NcSlider, { min: 0, max: 10, step: 3, value: 0, showTicks: true }));
  assert.match(nonDivHtml, /\bstep="any"/, 'Non-divisible range (0..10 step 3) must set step="any" on <input type="range">');

  await withMockDOM(async ({ document }) => {
    const host = document.createElement('div');
    document.body.appendChild(host);

    const emitted = [];
    const val = signal(0);
    render(
      h(() =>
        h(NcSlider, {
          min: 0,
          max: 10,
          step: 3,
          value: val,
          showTicks: true,
          onChange: (v) => {
            val.value = v;
            emitted.push(v);
          },
        }),
      ),
      host,
    );

    const input = host.querySelector('input.nc-slider-input');
    assert.equal(input.getAttribute('step'), 'any');

    // Drag snapping: intermediate values snap to {0, 3, 6, 9, 10} and sync input.value
    input.value = '1.4';
    input.dispatchEvent({ type: 'input', target: input });
    await flush();
    assert.equal(input.value, '0', '1.4 must snap back to 0');
    assert.deepEqual(emitted, [], 'Snapping back to current stop 0 must not emit redundant onChange');

    input.value = '1.5';
    input.dispatchEvent({ type: 'input', target: input });
    await flush();
    assert.equal(val.value, 3);
    assert.equal(input.value, '3');

    input.value = '9.2';
    input.dispatchEvent({ type: 'input', target: input });
    await flush();
    assert.equal(val.value, 9);
    assert.equal(input.value, '9');

    input.value = '9.6';
    input.dispatchEvent({ type: 'input', target: input });
    await flush();
    assert.equal(val.value, 10, '9.6 must snap to exact max=10');
    assert.equal(input.value, '10');
    assert.deepEqual(emitted, [3, 9, 10]);

    // Keyboard stepping: Home -> ArrowRight through 0,3,6,9,10 -> ArrowLeft back to 0 -> End -> PageDown/PageUp
    emitted.length = 0;
    input.dispatchEvent({ type: 'keydown', key: 'Home' });
    await flush();
    assert.equal(val.value, 0);

    for (const expected of [3, 6, 9, 10, 10]) {
      input.dispatchEvent({ type: 'keydown', key: 'ArrowRight' });
      await flush();
      assert.equal(val.value, expected, `ArrowRight must reach ${expected}`);
    }
    for (const expected of [9, 6, 3, 0, 0]) {
      input.dispatchEvent({ type: 'keydown', key: 'ArrowLeft' });
      await flush();
      assert.equal(val.value, expected, `ArrowLeft must reach ${expected}`);
    }

    input.dispatchEvent({ type: 'keydown', key: 'End' });
    await flush();
    assert.equal(val.value, 10, 'End must jump directly to max=10');

    input.dispatchEvent({ type: 'keydown', key: 'ArrowDown' });
    await flush();
    assert.equal(val.value, 9, 'ArrowDown from max=10 must step to 9');

    input.dispatchEvent({ type: 'keydown', key: 'ArrowUp' });
    await flush();
    assert.equal(val.value, 10, 'ArrowUp from 9 must step to max=10');

    // Modifier shortcuts (Ctrl+ArrowLeft) must not be hijacked
    let modPrevented = false;
    input.dispatchEvent({
      type: 'keydown',
      key: 'ArrowLeft',
      ctrlKey: true,
      preventDefault() {
        modPrevented = true;
      },
    });
    assert.equal(modPrevented, false);
    assert.equal(val.value, 10);

    // Decimal non-divisible range (0..0.25 step 0.1): stops 0 -> 0.1 -> 0.2 -> 0.25 and back cleanly
    const decVal = signal(0);
    render(
      h(() =>
        h(NcSlider, {
          min: 0,
          max: 0.25,
          step: 0.1,
          value: decVal,
          onChange: (v) => {
            decVal.value = v;
          },
        }),
      ),
      host,
    );
    const decInput = host.querySelector('input.nc-slider-input');
    assert.equal(decInput.getAttribute('step'), 'any');
    for (const expected of [0.1, 0.2, 0.25]) {
      decInput.dispatchEvent({ type: 'keydown', key: 'ArrowRight' });
      await flush();
      assert.equal(decVal.value, expected);
    }
    for (const expected of [0.2, 0.1, 0]) {
      decInput.dispatchEvent({ type: 'keydown', key: 'ArrowLeft' });
      await flush();
      assert.equal(decVal.value, expected);
    }

    // RTL direction reverses horizontal ArrowLeft/ArrowRight
    const rtlHost = document.createElement('div');
    rtlHost.setAttribute('dir', 'rtl');
    document.body.appendChild(rtlHost);
    const rtlVal = signal(0);
    render(
      h(() =>
        h(NcSlider, {
          min: 0,
          max: 10,
          step: 3,
          value: rtlVal,
          onChange: (v) => {
            rtlVal.value = v;
          },
        }),
      ),
      rtlHost,
    );
    const rtlInput = rtlHost.querySelector('input.nc-slider-input');
    rtlInput.dispatchEvent({ type: 'keydown', key: 'ArrowLeft' });
    await flush();
    assert.equal(rtlVal.value, 3, 'In RTL, ArrowLeft must increase slider value');
    rtlInput.dispatchEvent({ type: 'keydown', key: 'ArrowRight' });
    await flush();
    assert.equal(rtlVal.value, 0, 'In RTL, ArrowRight must decrease slider value');

    render(null, rtlHost);
    rtlHost.remove();
    render(null, host);
  });
});

// ---------------------------------------------------------------------------
// 18. M-20: NcDrawer closes native <dialog> under untrack() and defers
//     _restoreFocus() out of render() into afterViewChecked()/onDestroy()
// ---------------------------------------------------------------------------

test('NcDrawer (M-20): closes native <dialog> under untrack() and defers focus restoration to afterViewChecked() without subscribing closed drawer to focus-listener signals', async () => {
  await withMockDOM(async ({ document }) => {
    const host = document.createElement('div');
    document.body.appendChild(host);

    const drawerOpen = signal(false);
    const unrelated = signal(0);
    let drawerRenderCount = 0;

    class TrackedDrawer extends NcDrawer {
      render() {
        drawerRenderCount++;
        return super.render();
      }
    }

    render(
      h(() =>
        h(
          'div',
          null,
          h('button', { type: 'button', class: 'm20-trigger' }, 'Open'),
          h(
            TrackedDrawer,
            { open: drawerOpen, title: 'Untracked Close', onClose: () => (drawerOpen.value = false) },
            h('button', { type: 'button', class: 'm20-inside' }, 'Inside'),
          ),
        ),
      ),
      host,
    );

    const trigger = host.querySelector('.m20-trigger');
    assert.ok(trigger);

    /** @type {Array<{ dialogOpen: boolean, dialogConnected: boolean, queryResult: any }>} */
    const focusSnapshots = [];
    let currentDialog = null;
    const origFocus = trigger.focus.bind(trigger);
    trigger.focus = () => {
      origFocus();
      // Simulate real browser dispatching synchronous focus listener that reads an unrelated signal
      void unrelated.value;
      focusSnapshots.push({
        dialogOpen: Boolean(currentDialog?.open),
        dialogConnected: Boolean(currentDialog?.parentNode),
        queryResult: host.querySelector('dialog.nc-drawer-native'),
      });
    };

    // Focus trigger, open drawer, move focus inside drawer
    origFocus();
    drawerOpen.value = true;
    await flush();

    currentDialog = host.querySelector('dialog.nc-drawer-native');
    const insideBtn = host.querySelector('.m20-inside');
    assert.ok(currentDialog && currentDialog.open && insideBtn);
    insideBtn.focus();
    assert.equal(document.activeElement, insideBtn);

    // Close drawer: dialog must close and detach BEFORE trigger.focus() runs
    drawerOpen.value = false;
    await flush();

    assert.equal(document.activeElement, trigger, 'Focus must restore to trigger after drawer closes');
    assert.equal(focusSnapshots.length, 1, 'Trigger focus must be restored once');
    assert.equal(focusSnapshots[0].dialogOpen, false, '<dialog> must be closed before focus restores');
    assert.equal(focusSnapshots[0].dialogConnected, false, '<dialog> must be detached before focus restores');
    assert.equal(focusSnapshots[0].queryResult, null, '<dialog> must be removed from host before focus restores');

    // Mutating the unrelated signal read inside trigger.focus() must NOT re-render closed NcDrawer
    const rendersAfterClose = drawerRenderCount;
    unrelated.value = 1;
    unrelated.value = 2;
    await flush();
    assert.equal(
      drawerRenderCount,
      rendersAfterClose,
      'Closed NcDrawer must NOT subscribe to unrelated signals read inside trigger focus listener',
    );

    render(null, host);
  });
});

// ---------------------------------------------------------------------------
// 19. M-21: NcDialogHost & NcDrawer preserve caller-managed focus inside
//     batched onClose handlers (do not clobber nextField.focus())
// ---------------------------------------------------------------------------

test('NcDialogHost & NcDrawer (M-21): preserve caller-managed focus moved inside batched onClose handlers', async () => {
  await withMockDOM(async ({ document }) => {
    const host = document.createElement('div');
    document.body.appendChild(host);

    // 1. NcDialogHost batched onClose: () => nextField.focus()
    const svc = createDialogService();
    render(
      h(() =>
        h(
          'div',
          null,
          h('button', { type: 'button', class: 'm21-dlg-trigger' }, 'Open Dialog'),
          h('input', { type: 'text', class: 'm21-dlg-next' }),
          h(NcDialogHost, { service: svc }),
        ),
      ),
      host,
    );

    const dlgTrigger = host.querySelector('.m21-dlg-trigger');
    const dlgNextField = host.querySelector('.m21-dlg-next');
    dlgTrigger.focus();

    const dlgRef = svc.open({
      title: 'Move Focus On Close',
      content: h('button', { type: 'button', class: 'm21-dlg-inside' }, 'Action'),
      onClose: () => {
        dlgNextField.focus();
      },
    });
    await flush();

    const dlgInside = host.querySelector('.m21-dlg-inside');
    assert.ok(dlgInside);
    dlgInside.focus();
    assert.equal(document.activeElement, dlgInside);

    // Closing inside batch() runs onClose -> dlgNextField.focus() before NcDialogItem unmounts
    batch(() => {
      dlgRef.close('ok');
    });
    await flush();
    assert.equal(
      document.activeElement,
      dlgNextField,
      'NcDialogItem must not clobber focus moved to nextField during batched onClose()',
    );

    // 2. NcDrawer batched onClose: () => { drawerOpen.value = false; nextField.focus(); }
    const drawerOpen = signal(false);
    render(
      h(() =>
        h(
          'div',
          null,
          h('button', { type: 'button', class: 'm21-drw-trigger' }, 'Open Drawer'),
          h('input', { type: 'text', class: 'm21-drw-next' }),
          h(
            NcDrawer,
            {
              open: drawerOpen,
              title: 'Focus Handoff',
              onClose: () => {
                batch(() => {
                  drawerOpen.value = false;
                  host.querySelector('.m21-drw-next')?.focus();
                });
              },
            },
            h('button', { type: 'button', class: 'm21-drw-inside' }, 'Inside'),
          ),
        ),
      ),
      host,
    );

    const drwTrigger = host.querySelector('.m21-drw-trigger');
    const drwNextField = host.querySelector('.m21-drw-next');
    drwTrigger.focus();

    drawerOpen.value = true;
    await flush();
    const drwInside = host.querySelector('.m21-drw-inside');
    assert.ok(drwInside);
    drwInside.focus();

    // Trigger drawer close button (runs batched onClose moving focus to nextField)
    const drwCloseBtn = host.querySelector('.nc-drawer-close-btn');
    assert.ok(drwCloseBtn);
    drwCloseBtn.dispatchEvent({ type: 'click' });
    await flush();
    assert.equal(
      document.activeElement,
      drwNextField,
      'NcDrawer must not clobber focus moved to nextField during batched onClose()',
    );

    // 3. NcDrawer unmounted directly via onDestroy inside batch() with focus moved elsewhere
    const showDrawer = signal(true);
    drwTrigger.focus();
    render(
      h(() =>
        h(
          'div',
          null,
          h('button', { type: 'button', class: 'm21-drw2-trigger' }, 'Open 2'),
          h('input', { type: 'text', class: 'm21-drw2-next' }),
          showDrawer.value
            ? h(NcDrawer, { open: true, title: 'Unmount Handoff' }, h('button', { type: 'button', class: 'm21-drw2-inside' }, 'Inside 2'))
            : null,
        ),
      ),
      host,
    );
    await flush();
    const drw2Next = host.querySelector('.m21-drw2-next');
    host.querySelector('.m21-drw2-inside')?.focus();
    batch(() => {
      showDrawer.value = false;
      drw2Next.focus();
    });
    await flush();
    assert.equal(
      document.activeElement,
      drw2Next,
      'NcDrawer onDestroy must not clobber focus moved to nextField during batched unmount',
    );

    render(null, host);
  });
});

// ---------------------------------------------------------------------------
// 20. M-22 & L-14: Controlled NcSlider DOM value sync on rejected/clamped
//     updates & nearest-[dir] ancestor RTL detection
// ---------------------------------------------------------------------------

test('NcSlider (M-22 & L-14): keeps DOM input.value synced when parent rejects/clamps updates and checks nearest [dir] ancestor for RTL', async () => {
  await withMockDOM(async ({ document }) => {
    const host = document.createElement('div');
    document.body.appendChild(host);

    // M-22: Non-divisible controlled slider clamped at <= 6
    const sVal = signal(6);
    render(
      h(() =>
        h(NcSlider, {
          min: 0,
          max: 10,
          step: 3,
          value: sVal,
          onChange: (v) => {
            if (v <= 6) sVal.value = v;
          },
        }),
      ),
      host,
    );

    const input = host.querySelector('input.nc-slider-input');
    assert.equal(input.value, '6');

    // Pressing ArrowRight attempts 9 -> parent rejects -> BOTH sVal.value and input.value stay 6
    input.dispatchEvent({ type: 'keydown', key: 'ArrowRight' });
    await flush();
    assert.equal(sVal.value, 6, 'Controlled signal value must remain 6 when parent rejects 9');
    assert.equal(input.value, '6', 'DOM input.value must snap back to "6" when parent rejects ArrowRight');

    // Dragging (input event) to 9 -> parent rejects -> BOTH stay 6
    input.value = '9';
    input.dispatchEvent({ type: 'input', target: input });
    await flush();
    assert.equal(sVal.value, 6);
    assert.equal(input.value, '6', 'DOM input.value must snap back to "6" when parent rejects drag input');

    // Dragging down to 3 -> parent accepts -> BOTH update to 3
    input.value = '3';
    input.dispatchEvent({ type: 'input', target: input });
    await flush();
    assert.equal(sVal.value, 3);
    assert.equal(input.value, '3');

    // Divisible controlled slider rejecting drag update also snaps DOM input.value back
    const divVal = signal(40);
    render(
      h(() =>
        h(NcSlider, {
          min: 0,
          max: 100,
          step: 10,
          value: divVal,
          onChange: (v) => {
            if (v <= 50) divVal.value = v;
          },
        }),
      ),
      host,
    );
    const divInput = host.querySelector('input.nc-slider-input');
    divInput.value = '80';
    divInput.dispatchEvent({ type: 'input', target: divInput });
    await flush();
    assert.equal(divVal.value, 40);
    assert.equal(divInput.value, '40', 'Divisible controlled slider must also re-sync DOM input.value when rejected');

    // L-14: Nested dir="ltr" inside outer dir="rtl" must resolve to LTR (ArrowRight increases)
    const outerRtl = document.createElement('div');
    outerRtl.setAttribute('dir', 'rtl');
    const innerLtr = document.createElement('div');
    innerLtr.setAttribute('dir', 'ltr');
    outerRtl.appendChild(innerLtr);
    document.body.appendChild(outerRtl);

    const ltrVal = signal(3);
    render(
      h(() =>
        h(NcSlider, {
          min: 0,
          max: 10,
          step: 3,
          value: ltrVal,
          onChange: (v) => {
            ltrVal.value = v;
          },
        }),
      ),
      innerLtr,
    );

    const ltrInput = innerLtr.querySelector('input.nc-slider-input');
    ltrInput.dispatchEvent({ type: 'keydown', key: 'ArrowRight' });
    await flush();
    assert.equal(ltrVal.value, 6, 'Inner dir="ltr" inside outer dir="rtl" must treat ArrowRight as increment');
    ltrInput.dispatchEvent({ type: 'keydown', key: 'ArrowLeft' });
    await flush();
    assert.equal(ltrVal.value, 3, 'Inner dir="ltr" inside outer dir="rtl" must treat ArrowLeft as decrement');

    // Fallback to getComputedStyle().direction === 'rtl' when no [dir] ancestor exists
    const noDirHost = document.createElement('div');
    document.body.appendChild(noDirHost);
    const cssRtlVal = signal(3);
    render(
      h(() =>
        h(NcSlider, {
          min: 0,
          max: 10,
          step: 3,
          value: cssRtlVal,
          onChange: (v) => {
            cssRtlVal.value = v;
          },
        }),
      ),
      noDirHost,
    );
    const prevGetComputedStyle = globalThis.getComputedStyle;
    globalThis.getComputedStyle = /** @type {any} */ (() => ({ direction: 'rtl' }));
    try {
      const cssRtlInput = noDirHost.querySelector('input.nc-slider-input');
      cssRtlInput.dispatchEvent({ type: 'keydown', key: 'ArrowLeft' });
      await flush();
      assert.equal(cssRtlVal.value, 6, 'CSS direction: rtl via getComputedStyle must treat ArrowLeft as increment');
    } finally {
      if (prevGetComputedStyle === undefined) delete globalThis.getComputedStyle;
      else globalThis.getComputedStyle = prevGetComputedStyle;
    }

    render(null, noDirHost);
    noDirHost.remove();
    render(null, innerLtr);
    outerRtl.remove();
    render(null, host);
  });
});

// ---------------------------------------------------------------------------
// 21. L-17: NcMenu typeahead matches .nc-menu-item-label rather than custom
//     non-string icon glyph text
// ---------------------------------------------------------------------------

test('NcMenu (L-17): typeahead matches .nc-menu-item-label text rather than custom non-string icon glyphs', async () => {
  await withMockDOM(async ({ document }) => {
    const host = document.createElement('div');
    document.body.appendChild(host);

    render(
      h(
        NcMenu,
        { trigger: h(NcButton, { size: 'sm' }, 'Actions') },
        h(NcMenuItem, { icon: h('span', null, '⚙') }, 'Archive'),
        h(NcMenuItem, { icon: h('span', null, '★') }, 'Delete'),
        h(NcMenuItem, { icon: h('span', null, '✎') }, 'Rename'),
      ),
      host,
    );

    host.querySelector('.nc-menu-trigger').dispatchEvent({ type: 'click' });
    await flush();

    const menuPanel = host.querySelector('.nc-menu-panel');
    const items = menuPanel.querySelectorAll('button[role="menuitem"]');
    assert.equal(items.length, 3);

    items[0].focus();
    // Typing 'd' must match "Delete" even though its custom icon renders "★" before the label
    menuPanel.dispatchEvent({ type: 'keydown', key: 'd' });
    assert.equal(document.activeElement, items[1], 'Typeahead "d" must match Delete via .nc-menu-item-label');

    // Typing 'r' must match "Rename"
    menuPanel.dispatchEvent({ type: 'keydown', key: 'r' });
    assert.equal(document.activeElement, items[2], 'Typeahead "r" must match Rename via .nc-menu-item-label');

    // Typing the decorative icon glyph '★' must NOT match Delete
    menuPanel.dispatchEvent({ type: 'keydown', key: '★' });
    assert.equal(document.activeElement, items[2], 'Typeahead must ignore decorative icon glyphs');

    render(null, host);
  });
});

// ---------------------------------------------------------------------------
// 22. M-17, M-18, M-19, M-23: Production recipes security & correctness checks
// ---------------------------------------------------------------------------

test('docs/recipes (M-17, M-18, M-19, M-23): fail-closed DB TLS, safe Redis/WS fanout, hardened Docker/K8s manifests, and hardened Stripe/S3/OIDC recipes', () => {
  const recipesDir = path.resolve(__dirname, '../../docs/recipes');

  // M-17: driver-escape-hatch-pg-mysql2.md
  const dbRecipe = fs.readFileSync(path.join(recipesDir, 'driver-escape-hatch-pg-mysql2.md'), 'utf8');
  assert.doesNotMatch(dbRecipe, /NODE_ENV\s*===\s*['"]production['"]/, 'M-17: must not use fail-open NODE_ENV === "production" TLS checks');
  assert.match(dbRecipe, /import\s*\{[^}]*\bisProductionEnv\b[^}]*\}\s*from\s*'@nulweld\/server'/, 'M-17: must import isProductionEnv from @nulweld/server');
  assert.equal((dbRecipe.match(/ssl:\s*(?:isProductionEnv\(\)|isProd)\s*\?\s*\{\s*rejectUnauthorized:\s*true\s*\}/g) || []).length, 3, 'M-17: all 3 pool constructors must set fail-closed TLS');

  // M-18: horizontal-scaling-redis.md
  const redisRecipe = fs.readFileSync(path.join(recipesDir, 'horizontal-scaling-redis.md'), 'utf8');
  assert.match(redisRecipe, /this\.redis\.on\('error'/, 'M-18: RedisRateLimitStore must attach error listener on this.redis');
  assert.match(redisRecipe, /this\.pub\.on\('error'/, 'M-18: WsRedisFanoutService must attach error listener on this.pub');
  assert.match(redisRecipe, /this\.sub\.on\('error'/, 'M-18: WsRedisFanoutService must attach error listener on this.sub');
  assert.match(redisRecipe, /\bsafeJsonParse\b/, 'M-18: must parse Redis pub/sub & WS frames via safeJsonParse');
  assert.match(redisRecipe, /client\.close\(4003,\s*'Missing tenant'\)/, 'M-18: OrdersGateway.onConnect must reject missing tenantId');
  assert.doesNotMatch(redisRecipe, /await fanout\.publishToRoom\(`tenant:\$\{client\.user\.tenantId\}`,\s*msg\)/, 'M-18: must not blindly rebroadcast client frames to room');

  // M-19: docker-compose.prod.yml & k8s-deployment.yaml
  const composeYml = fs.readFileSync(path.join(recipesDir, 'docker-compose.prod.yml'), 'utf8');
  const k8sYaml = fs.readFileSync(path.join(recipesDir, 'k8s-deployment.yaml'), 'utf8');
  assert.doesNotMatch(composeYml, /mysqladmin\s+ping[^\n]*-p"/, 'M-19: mysqladmin healthcheck must not pass password on CLI argv');
  assert.match(composeYml, /MYSQL_PWD=\\"\$\$MYSQL_ROOT_PASSWORD\\"\s+mysqladmin\s+ping/, 'M-19: mysqladmin must receive password via MYSQL_PWD env');
  assert.doesNotMatch(composeYml, /APP_PROJECT:-erp-api/, 'M-19: docker-compose.prod.yml must not default APP_PROJECT to SQLite erp-api');
  assert.doesNotMatch(composeYml, /dist\/apps\/erp-api\/server\/db\.config\.js/, 'M-19: docker-compose.prod.yml must not hardcode erp-api db.config.js');
  assert.doesNotMatch(k8sYaml, /dist\/apps\/erp-api\/server\/db\.config\.js/, 'M-19: k8s-deployment.yaml must not hardcode erp-api db.config.js');
  assert.match(composeYml, /CORS_ORIGINS:/, 'M-19: docker-compose.prod.yml must align CORS_ORIGINS');
  assert.match(k8sYaml, /name:\s*CORS_ORIGINS/, 'M-19: k8s-deployment.yaml must align CORS_ORIGINS');

  // M-23: production-integrations.md
  const integrationsDoc = fs.readFileSync(path.join(recipesDir, 'production-integrations.md'), 'utf8');
  assert.match(integrationsDoc, /Invalid Stripe signature/, 'M-23: Stripe defineController snippet must catch constructEvent errors and throw BadRequestException');
  assert.match(integrationsDoc, /safeSub/, 'M-23: S3 upload middleware must validate/sanitize user.sub');
  assert.match(integrationsDoc, /rateLimit\(/, 'M-23: S3 upload recipe must document mounting path-scoped rateLimit()');
  assert.match(integrationsDoc, /refreshPromise/, 'M-23: OidcAuthGuard must deduplicate concurrent JWKS refreshes');
  assert.match(integrationsDoc, /!\s*jwk\.alg\s*\|\|\s*jwk\.alg\s*===\s*'RS256'/, 'M-23: OidcAuthGuard must restrict jwk.alg to RS256');
  assert.doesNotMatch(integrationsDoc, /!cached\s*&&\s*now\s*<\s*this\.cacheExpiresAt\s*&&\s*now\s*-\s*this\.lastRefreshAt\s*<\s*30_000/, 'M-23: OIDC JWKS cooldown must not be bypassed when cacheExpiresAt has passed');
});
