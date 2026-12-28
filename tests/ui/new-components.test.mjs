import test from 'node:test';
import assert from 'node:assert/strict';

import { h, render, renderToString, signal } from '../../packages/core/index.js';
import {
  NcAutocomplete,
  NcDatepicker,
  NcFileUpload,
  NcInfiniteScroll,
  NcTree,
  NcVirtualScroll,
  NcField,
  NcInput,
  NcSelect,
  NcTabs,
  NcMenu,
  NcTable,
  NcIcon,
  NC_ICON_NAMES,
} from '../../packages/components/index.js';
import * as basicShim from '../../packages/components/basic-components.js';
import * as formDataShim from '../../packages/components/form-data-components.js';
import { withMockDOM } from './_mock-dom.mjs';

/**
 * Helper: run callback with both `document` and a lightweight `window` installed.
 * @param {(dom: any, win: any) => any} fn
 */
async function withMockBrowser(fn) {
  return withMockDOM(async (dom) => {
    const prevWin = globalThis.window;
    const listeners = new Map();
    const win = {
      innerWidth: 1280,
      innerHeight: 800,
      addEventListener(type, cb) {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type).add(cb);
      },
      removeEventListener(type, cb) {
        listeners.get(type)?.delete(cb);
      },
      dispatchEvent(evt) {
        const type = typeof evt === 'string' ? evt : evt.type;
        for (const cb of [...(listeners.get(type) || [])]) cb(evt);
      },
    };
    globalThis.window = /** @type {any} */ (win);
    try {
      return await fn(dom, win);
    } finally {
      if (prevWin === undefined) delete globalThis.window;
      else globalThis.window = prevWin;
    }
  });
}

// ---------------------------------------------------------------------------
// 0. Exports, Shims & New Icons
// ---------------------------------------------------------------------------

test('@nulweld/components exports all 6 new components, preserves shims, and includes 12 new NcIcon names', () => {
  assert.equal(typeof NcAutocomplete, 'function');
  assert.equal(typeof NcDatepicker, 'function');
  assert.equal(typeof NcFileUpload, 'function');
  assert.equal(typeof NcInfiniteScroll, 'function');
  assert.equal(typeof NcTree, 'function');
  assert.equal(typeof NcVirtualScroll, 'function');

  // Backwards-compatible shims remain intact
  assert.equal(typeof basicShim.NcButton, 'function');
  assert.equal(typeof basicShim.NcLayout, 'function');
  assert.equal(typeof formDataShim.NcSelect, 'function');
  assert.equal(formDataShim.NcAutocomplete, NcAutocomplete);
  assert.equal(formDataShim.NcTree, NcTree);

  const newIcons = [
    'calendar',
    'clock',
    'upload',
    'file',
    'folder',
    'terminal',
    'book',
    'database',
    'server',
    'zap',
    'keyboard',
    'palette',
  ];
  for (const name of newIcons) {
    assert.ok(NC_ICON_NAMES.includes(name), `Expected NC_ICON_NAMES to include "${name}"`);
    const html = renderToString(h(NcIcon, { name }));
    assert.match(html, /<nc-icon[^>]*class="nc-icon[^"]*"/);
    assert.match(html, /<svg[^>]*viewBox="0 0 24 24"/);
  }
  assert.equal(NC_ICON_NAMES.length, 53);
});

// ---------------------------------------------------------------------------
// 1. NcAutocomplete
// ---------------------------------------------------------------------------

test('NcAutocomplete: SSR markup, FieldContext wiring, and Signal value', () => {
  const query = signal('Resolve');
  const html = renderToString(
    h(
      NcField,
      { label: 'Framework', error: 'Selection required' },
      h(NcAutocomplete, {
        value: query,
        options: ['Nulweld', 'Nulweld UI'],
        placeholder: 'Search...',
        loading: true,
      }),
    ),
  );
  assert.match(html, /<nc-autocomplete[^>]*class="nc-autocomplete nc-autocomplete-has-value nc-autocomplete-loading"/);
  assert.match(html, /role="combobox"/);
  assert.match(html, /aria-autocomplete="list"/);
  assert.match(html, /aria-haspopup="listbox"/);
  assert.match(html, /aria-expanded="false"/);
  assert.match(html, /aria-invalid="true"/);
  assert.match(html, /nc-input-danger/);
  assert.match(html, /nc-autocomplete-inline-spinner/);
  assert.match(html, /nc-autocomplete-clear/);
});

test('NcAutocomplete: interactive filter, keyboard navigation skipping disabled, select, clear, Escape, outside click', async () => {
  await withMockBrowser(({ root, document }) => {
    const selected = [];
    const changes = [];
    let cleared = 0;

    const options = [
      { value: 'core', label: '@nulweld/web', icon: 'zap' },
      { value: 'disabled-pkg', label: '@nulweld/disabled', disabled: true },
      { value: 'components', label: '@nulweld/components', icon: 'palette' },
      { value: 'orm', label: '@nulweld/orm', icon: 'database' },
    ];

    render(
      h(NcAutocomplete, {
        options,
        placeholder: 'Pick package',
        onSelect: (opt) => selected.push(opt),
        onChange: (val, opt) => changes.push([val, opt?.value]),
        onClear: () => cleared++,
      }),
      root,
    );

    const input = root.querySelector('input.nc-input');
    assert.ok(input);
    assert.equal(input.getAttribute('aria-expanded'), 'false');

    // Focus opens panel (openOnFocus defaults to true)
    input.dispatchEvent({ type: 'focus' });
    assert.equal(input.getAttribute('aria-expanded'), 'true');
    const panel = root.querySelector('.nc-autocomplete-panel');
    assert.ok(panel);
    assert.equal(panel.getAttribute('role'), 'listbox');
    assert.equal(input.getAttribute('aria-controls'), panel.getAttribute('id'));

    // First enabled option is active (index 0); ArrowDown skips disabled index 1 -> jumps to index 2 (@nulweld/components)
    input.dispatchEvent({ type: 'keydown', key: 'ArrowDown' });
    let activeOpt = root.querySelector('.nc-select-option-active');
    assert.ok(activeOpt);
    assert.equal(activeOpt.textContent, '@nulweld/components');
    assert.equal(input.getAttribute('aria-activedescendant'), activeOpt.getAttribute('id'));

    // End jumps to last enabled (@nulweld/orm); Home jumps back to first enabled (@nulweld/web)
    input.dispatchEvent({ type: 'keydown', key: 'End' });
    assert.equal(root.querySelector('.nc-select-option-active')?.textContent, '@nulweld/orm');
    input.dispatchEvent({ type: 'keydown', key: 'Home' });
    assert.equal(root.querySelector('.nc-select-option-active')?.textContent, '@nulweld/web');

    // ArrowUp wraps around to last enabled (@nulweld/orm)
    input.dispatchEvent({ type: 'keydown', key: 'ArrowUp' });
    assert.equal(root.querySelector('.nc-select-option-active')?.textContent, '@nulweld/orm');

    // Enter selects active option and closes panel
    input.dispatchEvent({ type: 'keydown', key: 'Enter' });
    assert.equal(selected.length, 1);
    assert.equal(selected[0].value, 'orm');
    assert.deepEqual(changes.at(-1), ['orm', 'orm']);
    assert.equal(input.value, '@nulweld/orm');
    assert.equal(root.querySelector('.nc-autocomplete-panel'), null);

    // Clear button resets value and fires onClear
    const clearBtn = root.querySelector('.nc-autocomplete-clear');
    assert.ok(clearBtn);
    clearBtn.dispatchEvent({ type: 'click' });
    assert.equal(cleared, 1);
    assert.equal(input.value, '');

    // Local filtering narrows options
    input.value = 'components';
    input.dispatchEvent({ type: 'input', target: input });
    const filteredOpts = root.querySelectorAll('.nc-select-option');
    assert.equal(filteredOpts.length, 1);
    assert.equal(filteredOpts[0].textContent, '@nulweld/components');

    // Escape closes panel
    input.dispatchEvent({ type: 'keydown', key: 'Escape' });
    assert.equal(root.querySelector('.nc-autocomplete-panel'), null);

    // Outside mousedown closes panel
    input.dispatchEvent({ type: 'focus' });
    assert.ok(root.querySelector('.nc-autocomplete-panel'));
    document.dispatchEvent({ type: 'mousedown', target: document.body });
    assert.equal(root.querySelector('.nc-autocomplete-panel'), null);

    render(null, root);
  });
});

test('NcAutocomplete: filterFn=null async mode, loading indicator, minChars, debounceMs + unmount cleanup', async () => {
  await withMockBrowser(async ({ root }) => {
    const searches = [];
    const loading = signal(false);
    render(
      h(NcAutocomplete, {
        options: ['Remote A', 'Remote B'],
        filterFn: null,
        loading,
        loadingText: 'Fetching...',
        minChars: 2,
        debounceMs: 25,
        onSearch: (q) => searches.push(q),
      }),
      root,
    );

    const input = root.querySelector('input.nc-input');
    // 1 char is below minChars=2 -> panel stays closed
    input.value = 'x';
    input.dispatchEvent({ type: 'input', target: input });
    assert.equal(root.querySelector('.nc-autocomplete-panel'), null);

    // 2 chars opens panel; filterFn=null keeps all remote options visible
    input.value = 'zz';
    input.dispatchEvent({ type: 'input', target: input });
    assert.equal(root.querySelectorAll('.nc-select-option').length, 2);
    assert.equal(searches.length, 0); // debounced

    // Loading signal shows dropdown loading indicator
    loading.value = true;
    const loadingEl = root.querySelector('.nc-autocomplete-loading-indicator');
    assert.ok(loadingEl);
    assert.match(loadingEl.textContent, /Fetching/);

    await new Promise((r) => setTimeout(r, 45));
    assert.deepEqual(searches, ['zz']);

    // Queue another debounced search and unmount before it fires -> must not leak
    input.value = 'zzz';
    input.dispatchEvent({ type: 'input', target: input });
    render(null, root);
    await new Promise((r) => setTimeout(r, 45));
    assert.deepEqual(searches, ['zz']);
  });
});

// ---------------------------------------------------------------------------
// 2. NcDatepicker
// ---------------------------------------------------------------------------

test('NcDatepicker: SSR renders date, datetime, and time modes cleanly', () => {
  const dateHtml = renderToString(h(NcDatepicker, { value: '2026-06-15' }));
  assert.match(dateHtml, /<nc-datepicker[^>]*class="nc-datepicker nc-datepicker-md"/);
  assert.match(dateHtml, /role="combobox"/);
  assert.match(dateHtml, /aria-haspopup="dialog"/);
  assert.match(dateHtml, /value="2026-06-15"/);

  const timeHtml = renderToString(h(NcDatepicker, { mode: 'time', value: '14:30', editable: false }));
  assert.match(timeHtml, /14:30/);
  assert.doesNotMatch(timeHtml, /nc-datepicker-trigger-input/);
});

test('NcDatepicker: calendar day selection, min/max/disabledDate, view cycling, keyboard nav, and datetime spinners', async () => {
  await withMockBrowser(async ({ root, document }) => {
    const emitted = [];
    const valSig = signal('2026-05-15');

    render(
      h(NcDatepicker, {
        value: valSig,
        min: '2026-05-10',
        max: '2026-05-20',
        disabledDate: (d) => d.getDate() === 16,
        firstDayOfWeek: 1,
        onChange: (iso, date) => {
          emitted.push([iso, date ? date.getDate() : null]);
          valSig.value = iso;
        },
      }),
      root,
    );

    const trigger = root.querySelector('.nc-datepicker-trigger');
    assert.ok(trigger);
    trigger.dispatchEvent({ type: 'click' });

    const panel = root.querySelector('.nc-datepicker-panel');
    assert.ok(panel);
    assert.equal(panel.getAttribute('role'), 'dialog');

    // 7 weekday headers starting with Mo (firstDayOfWeek=1) and 42 day cells
    const weekdays = root.querySelectorAll('.nc-datepicker-weekday');
    assert.equal(weekdays.length, 7);
    assert.equal(weekdays[0].textContent, 'Mo');
    const days = root.querySelectorAll('.nc-datepicker-day');
    assert.equal(days.length, 42);

    // Out-of-range & disabledDate cells are disabled
    const may09 = root.querySelector('[data-date="2026-05-09"]');
    const may16 = root.querySelector('[data-date="2026-05-16"]');
    const may18 = root.querySelector('[data-date="2026-05-18"]');
    assert.equal(may09.disabled, true);
    assert.equal(may16.disabled, true);
    assert.equal(may18.disabled, false);

    // Cycle days -> months -> years -> select 2027 -> select Feb -> back to days
    const viewBtn = root.querySelector('.nc-datepicker-month-label');
    assert.ok(viewBtn);
    viewBtn.dispatchEvent({ type: 'click' });
    assert.equal(root.querySelectorAll('.nc-datepicker-month-cell').length, 12);
    root.querySelector('.nc-datepicker-month-label').dispatchEvent({ type: 'click' });
    assert.equal(root.querySelectorAll('.nc-datepicker-year-cell').length, 12);
    // Cycle back to days view
    root.querySelector('.nc-datepicker-month-label').dispatchEvent({ type: 'click' });
    assert.equal(root.querySelectorAll('.nc-datepicker-day').length, 42);

    // Keyboard nav on grid: ArrowRight from May 15 -> May 16 (disabled) -> ArrowRight -> May 17 -> Enter selects May 17
    const grid = root.querySelector('.nc-datepicker-days');
    grid.dispatchEvent({ type: 'keydown', key: 'ArrowRight' });
    grid.dispatchEvent({ type: 'keydown', key: 'ArrowRight' });
    await Promise.resolve();
    grid.dispatchEvent({ type: 'keydown', key: 'Enter' });

    assert.equal(valSig.value, '2026-05-17');
    assert.deepEqual(emitted.at(-1), ['2026-05-17', 17]);
    // Closes panel after day selection in date mode
    assert.equal(root.querySelector('.nc-datepicker-panel'), null);

    // Clear button resets to null
    const clearBtn = root.querySelector('.nc-datepicker-clear');
    assert.ok(clearBtn);
    clearBtn.dispatchEvent({ type: 'click' });
    assert.equal(valSig.value, null);
    assert.deepEqual(emitted.at(-1), [null, null]);

    // Outside click closes panel
    trigger.dispatchEvent({ type: 'click' });
    assert.ok(root.querySelector('.nc-datepicker-panel'));
    document.dispatchEvent({ type: 'mousedown', target: document.body });
    assert.equal(root.querySelector('.nc-datepicker-panel'), null);

    render(null, root);
  });
});

test('NcDatepicker: datetime & time modes with minuteStep spinners and Escape close', async () => {
  await withMockBrowser(({ root }) => {
    const dtVal = signal('2026-05-15T23:45');
    render(
      h(NcDatepicker, {
        mode: 'datetime',
        value: dtVal,
        minuteStep: 15,
        onChange: (iso) => (dtVal.value = iso),
      }),
      root,
    );

    root.querySelector('.nc-datepicker-trigger').dispatchEvent({ type: 'click' });
    assert.ok(root.querySelector('.nc-datepicker-time-picker'));

    // Increase hour wraps 23 -> 00; increase minute wraps 45 + 15 -> 00
    root.querySelector('[aria-label="Increase hour"]').dispatchEvent({ type: 'click' });
    assert.equal(dtVal.value, '2026-05-15T00:45');
    root.querySelector('[aria-label="Increase minute"]').dispatchEvent({ type: 'click' });
    assert.equal(dtVal.value, '2026-05-15T00:00');

    // Escape closes panel and restores focus to input
    root.querySelector('.nc-datepicker-panel').dispatchEvent({ type: 'keydown', key: 'Escape' });
    assert.equal(root.querySelector('.nc-datepicker-panel'), null);

    // PageDown from Jan 31 clamps cleanly to Feb 28 (never overflows into March)
    dtVal.value = '2026-01-31T10:00';
    root.querySelector('.nc-datepicker-trigger').dispatchEvent({ type: 'click' });
    const grid = root.querySelector('.nc-datepicker-days');
    grid.dispatchEvent({ type: 'keydown', key: 'PageDown' });
    grid.dispatchEvent({ type: 'keydown', key: 'Enter' });
    assert.equal(dtVal.value, '2026-02-28T10:00');

    // Invalid spinner input resets DOM value back to current valid padded value
    const hourInput = root.querySelector('[aria-label="Hour"]');
    const minInput = root.querySelector('[aria-label="Minute"]');
    hourInput.value = '99';
    hourInput.dispatchEvent({ type: 'change', target: hourInput });
    assert.equal(hourInput.value, '10');
    assert.equal(dtVal.value, '2026-02-28T10:00');
    minInput.value = 'abc';
    minInput.dispatchEvent({ type: 'change', target: minInput });
    assert.equal(minInput.value, '00');

    render(null, root);
  });
});

test('NcDatepicker: Prev/Next month keeps roving tabindex & keyboard focus in view, rejects HH:mm in date mode, and Clear prevents blur-commit', async () => {
  await withMockBrowser(({ root }) => {
    const emitted = [];
    const valSig = signal('2026-01-15');

    render(
      h(NcDatepicker, {
        value: valSig,
        onChange: (iso) => {
          emitted.push(iso);
          valSig.value = iso;
        },
      }),
      root,
    );

    // Typing bare HH:mm into date mode must NOT parse as 2000-01-01
    const input = root.querySelector('.nc-datepicker-trigger-input');
    input.value = '14:30';
    input.dispatchEvent({ type: 'input', target: input });
    input.dispatchEvent({ type: 'keydown', key: 'Enter', target: input });
    assert.equal(valSig.value, '2026-01-15');
    assert.equal(emitted.length, 0);

    // Clear button prevents mousedown default so blur-commit never fires before click
    input.value = '2026-03-20';
    input.dispatchEvent({ type: 'input', target: input });
    const clearBtn = root.querySelector('.nc-datepicker-clear');
    let mousedownPrevented = false;
    clearBtn.dispatchEvent({
      type: 'mousedown',
      preventDefault() {
        mousedownPrevented = true;
      },
    });
    assert.equal(mousedownPrevented, true);
    clearBtn.dispatchEvent({ type: 'click' });
    assert.equal(emitted.length, 1);
    assert.equal(emitted[0], null);

    // Reset to 2026-01-15, open calendar, navigate Next month twice -> March 2026
    valSig.value = '2026-01-15';
    root.querySelector('.nc-datepicker-trigger').dispatchEvent({ type: 'click' });
    root.querySelector('[aria-label="Next month"]').dispatchEvent({ type: 'click' });
    root.querySelector('[aria-label="Next month"]').dispatchEvent({ type: 'click' });

    const tabbableDays = root
      .querySelectorAll('.nc-datepicker-day')
      .filter((el) => el.getAttribute('tabindex') === '0');
    assert.equal(tabbableDays.length, 1);
    assert.equal(tabbableDays[0].getAttribute('data-date'), '2026-03-15');

    // ArrowRight steps to 2026-03-16 inside March (does NOT teleport back to January)
    const grid = root.querySelector('.nc-datepicker-days');
    grid.dispatchEvent({ type: 'keydown', key: 'ArrowRight' });
    grid.dispatchEvent({ type: 'keydown', key: 'Enter' });
    assert.equal(valSig.value, '2026-03-16');

    render(null, root);
  });
});

// ---------------------------------------------------------------------------
// 3. NcFileUpload
// ---------------------------------------------------------------------------

test('NcFileUpload: SSR renders dropzone, file list, sizes, and item error alert', () => {
  const html = renderToString(
    h(NcFileUpload, {
      hint: 'PDF or PNG up to 5 MB',
      files: [
        { id: 'f1', name: 'spec.pdf', size: 2048 },
        { id: 'f2', name: 'corrupt.bin', size: 512, error: 'Unsupported format' },
      ],
    }),
  );
  assert.match(html, /<nc-file-upload[^>]*class="nc-file-upload"/);
  assert.match(html, /nc-file-upload-zone/);
  assert.match(html, /nc-file-upload-list/);
  assert.match(html, /spec\.pdf/);
  assert.match(html, /2\.0 KB/);
  assert.match(html, /nc-file-upload-item-error/);
  assert.match(html, /role="alert"[^>]*>Unsupported format/);
});

test('NcFileUpload: drag-depth flicker guard, accept/maxFileSize/maxFiles/validateFile validation, remove, keyboard', async () => {
  await withMockBrowser(({ root }) => {
    const addedBatches = [];
    const removed = [];
    const errorBatches = [];
    let currentFiles = [];

    render(
      h(NcFileUpload, {
        accept: '.pdf,image/*',
        maxFileSize: 1000,
        maxFiles: 2,
        validateFile: (f) => (f.name.includes('bad') ? 'Blocked filename' : null),
        onFilesAdded: (added) => addedBatches.push(added),
        onFileRemove: (f) => removed.push(f),
        onError: (errs) => errorBatches.push(errs),
        onChange: (list) => (currentFiles = list),
      }),
      root,
    );

    const zone = root.querySelector('.nc-file-upload-zone');
    const hiddenInput = root.querySelector('input.nc-file-upload-input');
    let pickerClicks = 0;
    hiddenInput.click = () => pickerClicks++;

    // Keyboard Enter & Space open hidden picker
    zone.dispatchEvent({ type: 'keydown', key: 'Enter' });
    zone.dispatchEvent({ type: 'keydown', key: ' ' });
    assert.equal(pickerClicks, 2);

    // Drag enter depth counter (nested child enter + leave keeps zone active until depth hits 0)
    zone.dispatchEvent({ type: 'dragenter' });
    zone.dispatchEvent({ type: 'dragenter' });
    assert.equal(zone.classList.contains('nc-file-upload-zone-active'), true);
    zone.dispatchEvent({ type: 'dragleave' });
    assert.equal(zone.classList.contains('nc-file-upload-zone-active'), true);
    zone.dispatchEvent({ type: 'dragleave' });
    assert.equal(zone.classList.contains('nc-file-upload-zone-active'), false);

    // Drop mix of valid & invalid files
    zone.dispatchEvent({
      type: 'drop',
      dataTransfer: {
        files: [
          { name: 'ok.pdf', size: 500, type: 'application/pdf' },
          { name: 'wrong.exe', size: 100, type: 'application/octet-stream' },
          { name: 'huge.png', size: 5000, type: 'image/png' },
          { name: 'bad.png', size: 200, type: 'image/png' },
          { name: 'photo.png', size: 400, type: 'image/png' },
          { name: 'overflow.pdf', size: 100, type: 'application/pdf' },
        ],
      },
    });

    assert.equal(currentFiles.length, 2);
    assert.deepEqual(
      currentFiles.map((f) => f.name),
      ['ok.pdf', 'photo.png'],
    );
    assert.equal(addedBatches.length, 1);
    assert.equal(errorBatches.length, 1);
    assert.equal(errorBatches[0].length, 4);
    assert.match(errorBatches[0][0].reason, /not accepted/i);
    assert.match(errorBatches[0][1].reason, /maximum size/i);
    assert.equal(errorBatches[0][2].reason, 'Blocked filename');
    assert.match(errorBatches[0][3].reason, /Maximum of 2/);
    assert.equal(zone.classList.contains('nc-file-upload-zone-error'), true);
    // Built-in validation reason is visibly surfaced in an alert element
    const alertEl = zone.querySelector('[role="alert"]');
    assert.ok(alertEl);
    assert.match(alertEl.textContent, /not accepted/i);

    // Remove first file (also clears built-in validation alert)
    const removeBtn = root.querySelector('[aria-label="Remove ok.pdf"]');
    assert.ok(removeBtn);
    removeBtn.dispatchEvent({ type: 'click' });
    assert.equal(zone.querySelector('[role="alert"]'), null);
    assert.equal(removed.length, 1);
    assert.equal(removed[0].name, 'ok.pdf');
    assert.equal(currentFiles.length, 1);

    render(null, root);
  });
});

// ---------------------------------------------------------------------------
// 4. NcInfiniteScroll
// ---------------------------------------------------------------------------

test('NcInfiniteScroll: SSR renders children, sentinel, loader, and end marker cleanly', () => {
  const loadingHtml = renderToString(
    h(
      NcInfiniteScroll,
      { hasMore: true, loading: true, loadingText: 'Fetching rows...', onLoadMore: () => {} },
      h('div', null, 'Row 1'),
    ),
  );
  assert.match(loadingHtml, /<nc-infinite-scroll[^>]*class="nc-infinite-scroll"/);
  assert.match(loadingHtml, /nc-infinite-scroll-sentinel/);
  assert.match(loadingHtml, /nc-infinite-scroll-loader/);
  assert.match(loadingHtml, /Fetching rows\.\.\./);
  assert.doesNotMatch(loadingHtml, /nc-infinite-scroll-end/);

  const endHtml = renderToString(
    h(
      NcInfiniteScroll,
      {
        hasMore: false,
        loading: false,
        endText: 'All caught up',
        height: 240,
        style: 'border: 1px solid var(--border-basic-color-3)',
        onLoadMore: () => {},
      },
      h('div', null, 'Row 1'),
    ),
  );
  assert.match(endHtml, /nc-infinite-scroll-end/);
  assert.match(endHtml, /All caught up/);
  // Preserves string style prop alongside numeric height
  assert.match(endHtml, /border:\s*1px solid var\(--border-basic-color-3\)/);
  assert.match(endHtml, /height:\s*240px/);
});

test('NcInfiniteScroll: IntersectionObserver triggers onLoadMore with async re-entrancy guard & cleanup', async () => {
  await withMockBrowser(async ({ root }) => {
    const prevIO = globalThis.IntersectionObserver;
    const observers = [];
    globalThis.IntersectionObserver = class MockIO {
      constructor(cb, opts) {
        this.cb = cb;
        this.opts = opts;
        this.observed = [];
        this.disconnected = false;
        observers.push(this);
      }
      observe(el) {
        this.observed.push(el);
      }
      disconnect() {
        this.disconnected = true;
      }
    };

    try {
      const hasMore = signal(true);
      let loadCalls = 0;
      let resolvePending;
      render(
        h(
          NcInfiniteScroll,
          {
            hasMore,
            scrollable: true,
            height: 300,
            threshold: 80,
            onLoadMore: () => {
              loadCalls++;
              return new Promise((res) => {
                resolvePending = res;
              });
            },
          },
          h('div', null, 'Item'),
        ),
        root,
      );

      assert.equal(observers.length, 1);
      assert.equal(observers[0].opts.rootMargin, '0px 0px 80px 0px');
      assert.equal(observers[0].opts.root, root.querySelector('nc-infinite-scroll'));

      // Trigger twice while first Promise is pending -> re-entrancy guard blocks second call
      observers[0].cb([{ isIntersecting: true }]);
      observers[0].cb([{ isIntersecting: true }]);
      assert.equal(loadCalls, 1);

      // Resolve first Promise -> subsequent intersection fires second load
      resolvePending();
      await Promise.resolve();
      await Promise.resolve();
      observers[0].cb([{ isIntersecting: true }]);
      assert.equal(loadCalls, 2);
      resolvePending();
      await Promise.resolve();

      // Flipping hasMore to false disconnects observer and renders end marker
      hasMore.value = false;
      assert.equal(observers[0].disconnected, true);
      assert.ok(root.querySelector('.nc-infinite-scroll-end'));

      render(null, root);
    } finally {
      if (prevIO === undefined) delete globalThis.IntersectionObserver;
      else globalThis.IntersectionObserver = prevIO;
    }
  });
});

test('NcInfiniteScroll: scroll-event fallback when IntersectionObserver is unavailable', async () => {
  await withMockBrowser(async ({ root }) => {
    const prevIO = globalThis.IntersectionObserver;
    delete globalThis.IntersectionObserver;
    try {
      let calls = 0;
      render(
        h(
          NcInfiniteScroll,
          {
            hasMore: true,
            scrollable: true,
            threshold: 100,
            onLoadMore: () => {
              calls++;
            },
          },
          h('div', null, 'Content'),
        ),
        root,
      );

      const host = root.querySelector('nc-infinite-scroll');
      host.scrollHeight = 1000;
      host.clientHeight = 300;
      host.scrollTop = 620; // remaining = 80 <= 100
      host.dispatchEvent({ type: 'scroll' });
      assert.equal(calls, 1);

      render(null, root);
    } finally {
      if (prevIO !== undefined) globalThis.IntersectionObserver = prevIO;
    }
  });
});

// ---------------------------------------------------------------------------
// 5. NcTree
// ---------------------------------------------------------------------------

const SAMPLE_TREE = [
  {
    id: 'packages',
    label: 'packages',
    icon: 'folder',
    children: [
      { id: 'core', label: 'core', icon: 'file' },
      { id: 'disabled-leaf', label: 'locked', disabled: true },
      {
        id: 'ui',
        label: 'ui',
        icon: 'folder',
        children: [{ id: 'tree', label: 'tree.js', icon: 'file' }],
      },
    ],
  },
  { id: 'readme', label: 'README.md', icon: 'book' },
];

test('NcTree: SSR renders role="tree", treeitem levels, expand button, and leaf spacer', () => {
  const html = renderToString(
    h(NcTree, {
      nodes: SAMPLE_TREE,
      defaultExpandedIds: ['packages'],
      defaultSelectedIds: ['core'],
      ariaLabel: 'Workspace files',
    }),
  );
  assert.match(html, /<nc-tree[^>]*role="tree"[^>]*aria-label="Workspace files"/);
  assert.match(html, /role="treeitem"[^>]*aria-expanded="true"[^>]*aria-level="1"/);
  assert.match(html, /role="group"/);
  assert.match(html, /nc-tree-chevron-open/);
  assert.match(html, /nc-tree-node-leaf-spacer/);
  assert.match(html, /nc-tree-node-selected/);
  assert.match(html, /aria-disabled="true"/);
});

test('NcTree: WAI-ARIA roving tabindex keyboard nav, selection, and checkable mode', async () => {
  await withMockBrowser(({ root, document }) => {
    const toggled = [];
    const selectedEvents = [];
    const checkedEvents = [];

    render(
      h(NcTree, {
        nodes: SAMPLE_TREE,
        selectionMode: 'multiple',
        checkable: true,
        onToggle: (id, exp) => toggled.push([id, exp]),
        onSelect: (node, ids) => selectedEvents.push([node.id, [...ids]]),
        onCheck: (ids, node) => checkedEvents.push([node.id, [...ids]]),
      }),
      root,
    );

    const tree = root.querySelector('nc-tree');
    assert.equal(tree.getAttribute('aria-multiselectable'), 'true');

    // Initially only 2 root nodes visible; first row has tabindex=0
    const row = (id) => root.querySelector(`[data-tree-node-id="${id}"]`);
    assert.equal(row('packages').getAttribute('tabindex'), '0');
    assert.equal(row('readme').getAttribute('tabindex'), '-1');
    assert.equal(row('core'), null);

    // ArrowRight on collapsed 'packages' expands it
    row('packages').focus();
    row('packages').dispatchEvent({ type: 'keydown', key: 'ArrowRight' });
    assert.deepEqual(toggled.at(-1), ['packages', true]);
    assert.ok(row('core'));

    // ArrowRight again on expanded 'packages' moves DOM focus to first enabled child ('core')
    row('packages').dispatchEvent({ type: 'keydown', key: 'ArrowRight' });
    assert.equal(document.activeElement, row('core'));

    // ArrowDown skips disabled 'disabled-leaf' -> moves to 'ui'
    row('core').dispatchEvent({ type: 'keydown', key: 'ArrowDown' });
    assert.equal(document.activeElement, row('ui'));

    // ArrowLeft on collapsed child 'ui' moves focus to parent 'packages'
    row('ui').dispatchEvent({ type: 'keydown', key: 'ArrowLeft' });
    assert.equal(document.activeElement, row('packages'));

    // End jumps to last visible enabled node ('readme'); Home jumps back to 'packages'
    row('packages').dispatchEvent({ type: 'keydown', key: 'End' });
    assert.equal(document.activeElement, row('readme'));
    row('readme').dispatchEvent({ type: 'keydown', key: 'Home' });
    assert.equal(document.activeElement, row('packages'));

    // Enter selects 'packages'; Space checks 'packages' (when checkable=true)
    row('packages').dispatchEvent({ type: 'keydown', key: 'Enter' });
    assert.deepEqual(selectedEvents.at(-1), ['packages', ['packages']]);
    row('packages').dispatchEvent({ type: 'keydown', key: ' ' });
    assert.deepEqual(checkedEvents.at(-1), ['packages', ['packages']]);

    // ArrowLeft on expanded 'packages' collapses it
    row('packages').dispatchEvent({ type: 'keydown', key: 'ArrowLeft' });
    assert.deepEqual(toggled.at(-1), ['packages', false]);
    assert.equal(row('core'), null);

    render(null, root);
  });
});

// ---------------------------------------------------------------------------
// 6. NcVirtualScroll
// ---------------------------------------------------------------------------

test('NcVirtualScroll: SSR deterministically slices initial window for 10,000 items', () => {
  const bigList = Array.from({ length: 10000 }, (_, i) => ({ id: i, title: `Row #${i}` }));
  const html = renderToString(
    h(NcVirtualScroll, {
      items: bigList,
      itemHeight: 40,
      height: 200, // 5 visible + 5 overscan = 10 items rendered
      overscan: 5,
      ariaLabel: 'Audit log',
      renderItem: (item) => h('span', null, item.title),
    }),
  );

  assert.match(html, /<nc-virtual-scroll-viewport[^>]*class="nc-virtual-scroll-viewport"/);
  assert.match(html, /class="nc-virtual-scroll-inner"[^>]*role="list"[^>]*aria-label="Audit log"/);
  assert.match(html, /height:\s*400000px/);
  assert.match(html, /translateY\(0px\)/);
  assert.match(html, /Row #0/);
  assert.match(html, /Row #9/);
  assert.doesNotMatch(html, /Row #10</);
  assert.doesNotMatch(html, /Row #9999/);
});

test('NcVirtualScroll: O(1) scroll windowing, translateY offset, onRangeChange, and emptyText', async () => {
  await withMockBrowser(({ root }) => {
    const ranges = [];
    const itemsSig = signal(Array.from({ length: 1000 }, (_, i) => `Item-${i}`));

    render(
      h(NcVirtualScroll, {
        items: itemsSig,
        itemHeight: 40,
        height: 200, // 5 visible
        overscan: 2,
        emptyText: 'Nothing to show',
        onRangeChange: (r) => ranges.push(r),
        renderItem: (item) => h('span', { class: 'vs-row' }, item),
      }),
      root,
    );

    // Initial range [0, 7)
    assert.deepEqual(ranges.at(-1), { startIndex: 0, endIndex: 7, total: 1000 });
    assert.equal(root.querySelectorAll('.vs-row').length, 7);

    // Scroll to 4000px (rawStart = 100 -> startIndex = 98, endIndex = 107, offset = 3920px)
    const inner = root.querySelector('.nc-virtual-scroll-inner');
    inner.scrollTop = 4000;
    inner.dispatchEvent({ type: 'scroll', currentTarget: inner });

    assert.deepEqual(ranges.at(-1), { startIndex: 98, endIndex: 107, total: 1000 });
    const content = root.querySelector('.nc-virtual-scroll-content');
    assert.equal(content.style.getPropertyValue('transform'), 'translateY(3920px)');
    const renderedTexts = root.querySelectorAll('.vs-row').map((el) => el.textContent);
    assert.equal(renderedTexts[0], 'Item-98');
    assert.equal(renderedTexts.at(-1), 'Item-106');
    assert.equal(renderedTexts.length, 9);

    // Shrinking list while scrolled far down clamps window + resets scrollTop so regrowing stays aligned at 0
    itemsSig.value = ['Short-0', 'Short-1', 'Short-2'];
    assert.deepEqual(
      root.querySelectorAll('.vs-row').map((el) => el.textContent),
      ['Short-0', 'Short-1', 'Short-2'],
    );
    assert.deepEqual(ranges.at(-1), { startIndex: 0, endIndex: 3, total: 3 });
    assert.equal(inner.scrollTop, 0);

    // Regrowing back to 500 items renders from index 0 at translateY(0px), NOT stale 4000px offset
    itemsSig.value = Array.from({ length: 500 }, (_, i) => `Regrown-${i}`);
    assert.deepEqual(ranges.at(-1), { startIndex: 0, endIndex: 7, total: 500 });
    assert.equal(root.querySelector('.nc-virtual-scroll-content').style.getPropertyValue('transform'), 'translateY(0px)');
    assert.equal(root.querySelectorAll('.vs-row')[0].textContent, 'Regrown-0');

    // Emptying Signal list renders emptyText
    itemsSig.value = [];
    assert.match(root.textContent, /Nothing to show/);

    render(null, root);
  });
});

// ---------------------------------------------------------------------------
// 7. SSR Hydration Determinism, FieldContext, A11y & Widget Regressions
// ---------------------------------------------------------------------------

test('UI SSR determinism: repeated renderToString() calls emit identical IDs across NcTabs, NcField, NcSelect, NcDatepicker', () => {
  const renderPage = () =>
    renderToString(
      h(
        'div',
        null,
        h(NcTabs, {
          items: [
            { value: 'a', label: 'Tab A', content: h('p', null, 'Panel A') },
            { value: 'b', label: 'Tab B', content: h('p', null, 'Panel B') },
          ],
        }),
        h(NcField, { label: 'Email', error: 'Required' }, h(NcInput, { placeholder: 'name@example.com' })),
        h(NcField, { label: 'Role', error: 'Pick one' }, h(NcSelect, { options: [{ value: 'a', label: 'Admin' }] })),
        h(NcDatepicker, { label: 'Start date', value: '2026-05-15' }),
      ),
    );

  const req1 = renderPage();
  const req2 = renderPage();
  assert.equal(req1, req2, 'Consecutive SSR requests must produce byte-identical deterministic IDs');
  // FieldContext wires id, aria-describedby, aria-invalid, and danger class onto NcInput & NcSelect
  assert.match(req1, /<input[^>]*class="[^"]*nc-input-danger[^"]*"[^>]*aria-describedby="[^"]+"[^>]*aria-invalid="true"/);
  assert.match(req1, /<nc-select[^>]*aria-describedby="[^"]+"[^>]*aria-invalid="true"[^>]*class="[^"]*nc-select-danger[^"]*"/);
});

test('UI A11y regressions: NcSelect shrinking options, NcAutocomplete loading Enter guard, NcTree aria-checked, NcTable button click, NcMenu Escape', async () => {
  await withMockBrowser(({ root }) => {
    // 1. NcSelect handles shrinking options without breaking keyboard selection
    const opts = signal([
      { value: 'a', label: 'Alpha' },
      { value: 'b', label: 'Beta' },
      { value: 'c', label: 'Gamma' },
    ]);
    let picked = null;
    render(h(NcSelect, { options: opts, onChange: (v) => { picked = v; } }), root);
    const trigger = root.querySelector('.nc-select');
    trigger.dispatchEvent({ type: 'keydown', key: 'ArrowDown' });
    trigger.dispatchEvent({ type: 'keydown', key: 'ArrowDown' });
    trigger.dispatchEvent({ type: 'keydown', key: 'ArrowDown' });
    // Shrink options to 1 item -> activeIndex clamps safely
    opts.value = [{ value: 'only', label: 'Only' }];
    trigger.dispatchEvent({ type: 'keydown', key: 'Enter' });
    assert.equal(picked, 'only');
    render(null, root);

    // 2. NcAutocomplete ignores Enter selection while loading=true
    let acPicked = null;
    render(
      h(NcAutocomplete, {
        options: [{ value: '1', label: 'One' }],
        loading: true,
        onSelect: (o) => { acPicked = o; },
      }),
      root,
    );
    const acInput = root.querySelector('input');
    acInput.dispatchEvent({ type: 'focus' });
    acInput.dispatchEvent({ type: 'keydown', key: 'Enter' });
    assert.equal(acPicked, null);
    render(null, root);

    // 3. NcTree emits aria-checked on role="treeitem" when checkable=true
    render(
      h(NcTree, {
        nodes: [{ id: 'n1', label: 'Node 1' }],
        checkable: true,
        defaultCheckedIds: ['n1'],
      }),
      root,
    );
    const treeItem = root.querySelector('[role="treeitem"]');
    assert.equal(treeItem.getAttribute('aria-checked'), 'true');
    assert.equal(treeItem.getAttribute('tabindex'), '0');
    render(null, root);

    // 4. NcTable ignores onRowClick when clicking an interactive button inside a row
    let rowClicks = 0;
    let btnClicks = 0;
    render(
      h(NcTable, {
        columns: [
          { key: 'name', label: 'Name' },
          {
            key: 'act',
            label: 'Action',
            render: () => h('button', { type: 'button', class: 'row-act', onClick: () => { btnClicks++; } }, 'Edit'),
          },
        ],
        rows: [{ id: 1, name: 'Row 1' }],
        onRowClick: () => { rowClicks++; },
      }),
      root,
    );
    const rowBtn = root.querySelector('.row-act');
    const tr = root.querySelector('.nc-row-clickable');
    tr.dispatchEvent({ type: 'click', target: rowBtn });
    assert.equal(rowClicks, 0, 'Clicking nested button must not fire onRowClick');
    rowBtn.dispatchEvent({ type: 'click' });
    assert.equal(btnClicks, 1);
    render(null, root);

    // 5. NcMenu Escape calls preventDefault & stopPropagation
    render(
      h(NcMenu, {
        trigger: h('button', { type: 'button' }, 'Open'),
        items: [{ id: 'i1', label: 'Item 1' }],
      }),
      root,
    );
    const menuTrigger = root.querySelector('.nc-menu-trigger');
    menuTrigger.dispatchEvent({ type: 'click' });
    let stopped = false;
    let prevented = false;
    globalThis.document.dispatchEvent({
      type: 'keydown',
      key: 'Escape',
      preventDefault() { prevented = true; },
      stopPropagation() { stopped = true; },
    });
    assert.equal(prevented, true);
    assert.equal(stopped, true);
    render(null, root);
  });
});

test('NcInfiniteScroll: rejected onLoadMore prevents retry storm, invokes onError, and loading true->false triggers recheck', async () => {
  await withMockBrowser(async ({ root }) => {
    const prevIO = globalThis.IntersectionObserver;
    const observers = [];
    globalThis.IntersectionObserver = class MockIO {
      constructor(cb, opts) {
        this.cb = cb;
        this.opts = opts;
        this.observeCount = 0;
        this.unobserveCount = 0;
        observers.push(this);
      }
      observe() {
        this.observeCount++;
      }
      unobserve() {
        this.unobserveCount++;
      }
      disconnect() {}
    };

    try {
      // 1. Rejected onLoadMore must NOT loop/recheck and must notify onError
      const errors = [];
      let calls = 0;
      const loadingSig = signal(false);
      const boom = new Error('network down');

      render(
        h(
          NcInfiniteScroll,
          {
            hasMore: true,
            loading: loadingSig,
            onLoadMore: () => {
              calls++;
              loadingSig.value = true;
              return Promise.reject(boom);
            },
            onError: (err) => {
              errors.push(err);
              loadingSig.value = false;
            },
          },
          h('div', null, 'Row'),
        ),
        root,
      );

      const obs = observers[0];
      assert.equal(obs.observeCount, 1);
      obs.cb([{ isIntersecting: true }]);
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(calls, 1, 'rejected onLoadMore must not trigger infinite retry storm');
      assert.equal(obs.unobserveCount, 0, 'rejected onLoadMore must not invoke recheck()');
      assert.deepEqual(errors, [boom]);
      render(null, root);

      // 2. Successful sync load that toggles loading true -> false triggers recheck() when loading completes
      observers.length = 0;
      let load2Calls = 0;
      const loading2 = signal(false);
      render(
        h(
          NcInfiniteScroll,
          {
            hasMore: true,
            loading: loading2,
            onLoadMore: () => {
              load2Calls++;
              loading2.value = true;
            },
          },
          h('div', null, 'Row'),
        ),
        root,
      );
      const obs2 = observers[0];
      obs2.cb([{ isIntersecting: true }]);
      assert.equal(load2Calls, 1);
      await Promise.resolve();
      await Promise.resolve();
      // While still loading, recheck did not re-observe
      assert.equal(obs2.unobserveCount, 0);
      // Transitioning loading true -> false invokes recheck (unobserve + observe)
      loading2.value = false;
      assert.equal(obs2.unobserveCount, 1, 'loading true->false must trigger recheck()');
      assert.equal(obs2.observeCount, 2);
      render(null, root);
    } finally {
      if (prevIO === undefined) delete globalThis.IntersectionObserver;
      else globalThis.IntersectionObserver = prevIO;
    }
  });
});

test('NcTree: handles cyclic node graphs and null entries safely, and marks visual checkbox aria-hidden="true"', async () => {
  await withMockBrowser(({ root }) => {
    const nodeA = { id: 'a', label: 'Node A', children: [] };
    const nodeB = { id: 'b', label: 'Node B', disabled: false, children: [nodeA, null] };
    nodeA.children.push(nodeB, nodeA, null, undefined);

    const cyclicNodes = [null, nodeA];
    const ssr = renderToString(
      h(NcTree, {
        nodes: cyclicNodes,
        defaultExpandedIds: ['a', 'b'],
        checkable: true,
      }),
    );
    assert.ok(ssr.includes('Node A'));
    assert.ok(ssr.includes('Node B'));

    // Interactive render + ArrowLeft cycle guard + aria-hidden visual checkbox
    render(
      h(NcTree, {
        nodes: cyclicNodes,
        defaultExpandedIds: ['a', 'b'],
        checkable: true,
      }),
      root,
    );

    const treeItems = root.querySelectorAll('[role="treeitem"]');
    assert.equal(treeItems.length, 2, 'cyclic descendants and null nodes must be skipped cleanly');
    const rowB = root.querySelector('[data-tree-node-id="b"]');
    assert.ok(rowB);
    // First ArrowLeft collapses expanded nodeB; second ArrowLeft moves focus to ancestor nodeA
    rowB.dispatchEvent({ type: 'keydown', key: 'ArrowLeft' });
    rowB.dispatchEvent({ type: 'keydown', key: 'ArrowLeft' });
    assert.equal(globalThis.document.activeElement, root.querySelector('[data-tree-node-id="a"]'));

    const rcCheckboxes = root.querySelectorAll('nc-checkbox');
    assert.equal(rcCheckboxes.length, 2);
    for (const cb of rcCheckboxes) {
      assert.equal(cb.getAttribute('aria-hidden'), 'true');
      const input = cb.querySelector('input[type="checkbox"]');
      assert.equal(input.getAttribute('aria-hidden'), 'true');
      assert.equal(input.getAttribute('tabindex'), '-1');
    }
    render(null, root);
  });
});

test('NcAutocomplete: controlled typing preserves user input when matching option value, and clears debounce timer on select/Escape/outside-click', async () => {
  await withMockBrowser(async ({ root, document }) => {
    const val = signal('');
    const searches = [];
    const options = [
      { value: 'ca', label: 'Canada' },
      { value: 'cam', label: 'Cameroon' },
      { value: 'us', label: 'United States' },
    ];

    render(
      h(NcAutocomplete, {
        value: val,
        options,
        debounceMs: 30,
        onInput: (q) => {
          val.value = q;
        },
        onSearch: (q) => searches.push(q),
      }),
      root,
    );

    const input = root.querySelector('input.nc-input');
    input.dispatchEvent({ type: 'focus' });

    // Typing 'ca' matches option value 'ca' — must NOT overwrite input with 'Canada'
    input.value = 'ca';
    input.dispatchEvent({ type: 'input', target: input });
    assert.equal(input.value, 'ca', 'controlled typing must not be overwritten by matching option label');

    // Selecting option immediately cancels pending debounced search
    const firstOpt = root.querySelector('.nc-select-option');
    assert.ok(firstOpt);
    firstOpt.dispatchEvent({ type: 'click' });
    await new Promise((r) => setTimeout(r, 50));
    assert.deepEqual(searches, [], 'selectOption() must cancel pending debounce timer');

    // True external value update displays matching option label
    val.value = 'us';
    assert.equal(input.value, 'United States');

    // Escape cancels pending debounce timer
    input.value = 'can';
    input.dispatchEvent({ type: 'input', target: input });
    input.dispatchEvent({ type: 'keydown', key: 'Escape' });
    await new Promise((r) => setTimeout(r, 50));
    assert.deepEqual(searches, [], 'Escape must cancel pending debounce timer');

    // Outside mousedown cancels pending debounce timer
    input.value = 'ca';
    input.dispatchEvent({ type: 'input', target: input });
    document.dispatchEvent({ type: 'mousedown', target: document.body });
    await new Promise((r) => setTimeout(r, 50));
    assert.deepEqual(searches, [], 'outside mousedown must cancel pending debounce timer');

    render(null, root);
  });
});

test('NcDatepicker: enforces time/datetime min/max, proper ARIA grid rows, forwards aria/required, and clamps overlay to right edge', async () => {
  await withMockBrowser(({ root }, win) => {
    // 1. mode="time" min/max enforcement (typed + spinner)
    const timeSig = signal('10:00');
    render(
      h(NcDatepicker, {
        mode: 'time',
        value: timeSig,
        min: '09:00',
        max: '17:30',
        onChange: (iso) => {
          timeSig.value = iso;
        },
      }),
      root,
    );
    const timeInput = root.querySelector('.nc-datepicker-trigger-input');
    timeInput.value = '08:30';
    timeInput.dispatchEvent({ type: 'input', target: timeInput });
    timeInput.dispatchEvent({ type: 'keydown', key: 'Enter', target: timeInput });
    assert.equal(timeSig.value, '10:00', 'time below min must be rejected');

    timeInput.value = '18:00';
    timeInput.dispatchEvent({ type: 'input', target: timeInput });
    timeInput.dispatchEvent({ type: 'keydown', key: 'Enter', target: timeInput });
    assert.equal(timeSig.value, '10:00', 'time above max must be rejected');

    timeInput.value = '17:30';
    timeInput.dispatchEvent({ type: 'input', target: timeInput });
    timeInput.dispatchEvent({ type: 'keydown', key: 'Enter', target: timeInput });
    assert.equal(timeSig.value, '17:30', 'time at exact max must be accepted');

    // Spinner increment beyond max is rejected and input resets
    root.querySelector('.nc-datepicker-trigger').dispatchEvent({ type: 'click' });
    root.querySelector('[aria-label="Increase hour"]').dispatchEvent({ type: 'click' });
    assert.equal(timeSig.value, '17:30');
    const hourSpin = root.querySelector('[aria-label="Hour"]');
    hourSpin.value = '05';
    hourSpin.dispatchEvent({ type: 'change', target: hourSpin });
    assert.equal(timeSig.value, '17:30');
    assert.equal(hourSpin.value, '17');
    render(null, root);

    // 2. mode="datetime" boundary day timestamp comparison
    const dtSig = signal('2026-05-12T12:00');
    render(
      h(NcDatepicker, {
        mode: 'datetime',
        value: dtSig,
        min: '2026-05-10T09:30',
        max: '2026-05-20T17:00',
        onChange: (iso) => {
          dtSig.value = iso;
        },
      }),
      root,
    );
    const dtInput = root.querySelector('.nc-datepicker-trigger-input');
    dtInput.value = '2026-05-10 08:00';
    dtInput.dispatchEvent({ type: 'input', target: dtInput });
    dtInput.dispatchEvent({ type: 'keydown', key: 'Enter', target: dtInput });
    assert.equal(dtSig.value, '2026-05-12T12:00', 'datetime before min timestamp on boundary day must be rejected');

    dtInput.value = '2026-05-20 18:00';
    dtInput.dispatchEvent({ type: 'input', target: dtInput });
    dtInput.dispatchEvent({ type: 'keydown', key: 'Enter', target: dtInput });
    assert.equal(dtSig.value, '2026-05-12T12:00', 'datetime after max timestamp on boundary day must be rejected');

    dtInput.value = '2026-05-10 09:30';
    dtInput.dispatchEvent({ type: 'input', target: dtInput });
    dtInput.dispatchEvent({ type: 'keydown', key: 'Enter', target: dtInput });
    assert.equal(dtSig.value, '2026-05-10T09:30');
    render(null, root);

    // 3. ARIA grid ownership (days, months, years), aria/required forwarding, and right-edge overlay clamping
    win.innerWidth = 1280;
    render(
      h(NcDatepicker, {
        value: '2026-05-15',
        required: true,
        'aria-label': 'Delivery date',
        'aria-describedby': 'delivery-hint',
      }),
      root,
    );
    const host = root.querySelector('nc-datepicker');
    const combobox = root.querySelector('input[role="combobox"]');
    assert.equal(host.getAttribute('aria-label'), null, 'aria-label must not stay on <nc-datepicker>');
    assert.equal(host.getAttribute('required'), null, 'required must not stay on <nc-datepicker>');
    assert.equal(combobox.getAttribute('aria-label'), 'Delivery date');
    assert.equal(combobox.getAttribute('aria-describedby'), 'delivery-hint');
    assert.equal(combobox.hasAttribute('required'), true);

    // Position trigger near right edge of 1280px viewport -> panel left clamped to 1280 - 256 - 4 = 1020px
    const trigger = root.querySelector('.nc-datepicker-trigger');
    trigger.getBoundingClientRect = () => ({ top: 100, bottom: 140, left: 1150, right: 1270, width: 120, height: 40 });
    trigger.dispatchEvent({ type: 'click' });
    const panel = root.querySelector('.nc-datepicker-panel');
    assert.equal(panel.style.getPropertyValue('left'), '1020px', 'datepicker fixed overlay must clamp to viewport right edge');

    // Single role="grid" owns 1 weekday row + 6 week rows = 7 rows
    const grid = panel.querySelector('[role="grid"]');
    assert.ok(grid);
    const dayRows = grid.querySelectorAll('[role="row"]');
    assert.equal(dayRows.length, 7, 'days grid must contain 1 weekday header row + 6 week rows');
    assert.equal(dayRows[0].querySelectorAll('[role="columnheader"]').length, 7);
    for (let w = 1; w <= 6; w++) {
      assert.equal(dayRows[w].querySelectorAll('[role="gridcell"]').length, 7);
    }

    // Months view: 3 rows x 4 gridcells
    root.querySelector('.nc-datepicker-month-label').dispatchEvent({ type: 'click' });
    const monthGrid = panel.querySelector('.nc-datepicker-month-grid');
    assert.equal(monthGrid.querySelectorAll('[role="row"]').length, 3);
    assert.equal(monthGrid.querySelectorAll('[role="gridcell"]').length, 12);

    // Years view: 3 rows x 4 gridcells
    root.querySelector('.nc-datepicker-month-label').dispatchEvent({ type: 'click' });
    const yearGrid = panel.querySelector('.nc-datepicker-year-grid');
    assert.equal(yearGrid.querySelectorAll('[role="row"]').length, 3);
    assert.equal(yearGrid.querySelectorAll('[role="gridcell"]').length, 12);

    render(null, root);
  });
});

test('NcVirtualScroll: fixes partial-row endIndex off-by-one, validates itemHeight, and emits listitem ARIA attributes', async () => {
  await withMockBrowser(({ root }) => {
    const items = Array.from({ length: 50 }, (_, i) => `Row-${i}`);
    const ranges = [];
    render(
      h(NcVirtualScroll, {
        items,
        itemHeight: 40,
        height: 200,
        overscan: 0,
        onRangeChange: (r) => ranges.push(r),
        renderItem: (item) => h('span', { class: 'vs-item' }, item),
      }),
      root,
    );

    // Scroll by half a row (20px): viewport [20, 220) overlaps rows 0..5 -> endIndex must be 6, NOT 5
    const inner = root.querySelector('.nc-virtual-scroll-inner');
    inner.scrollTop = 20;
    inner.dispatchEvent({ type: 'scroll', currentTarget: inner });
    assert.deepEqual(ranges.at(-1), { startIndex: 0, endIndex: 6, total: 50 });

    const spacer = root.querySelector('.nc-virtual-scroll-spacer');
    const content = root.querySelector('.nc-virtual-scroll-content');
    assert.equal(spacer.getAttribute('role'), 'none');
    assert.equal(content.getAttribute('role'), 'none');

    const listItems = root.querySelectorAll('[role="listitem"]');
    assert.equal(listItems.length, 6);
    assert.equal(listItems[0].getAttribute('aria-setsize'), '50');
    assert.equal(listItems[0].getAttribute('aria-posinset'), '1');
    assert.equal(listItems[5].getAttribute('aria-posinset'), '6');
    render(null, root);

    // Invalid itemHeight (Infinity / negative) safely falls back to 36px
    const infHtml = renderToString(
      h(NcVirtualScroll, {
        items: ['A', 'B'],
        itemHeight: Infinity,
        height: 200,
        renderItem: (x) => h('span', null, x),
      }),
    );
    assert.match(infHtml, /height:\s*72px/);
    assert.match(infHtml, /height:\s*36px/);
  });
});

test('NcFileUpload: strips MIME parameters in accept matching', async () => {
  await withMockBrowser(({ root }) => {
    const added = [];
    const errors = [];
    render(
      h(NcFileUpload, {
        accept: 'text/csv, application/json; charset=UTF-8',
        onFilesAdded: (list) => added.push(...list),
        onError: (errs) => errors.push(...errs),
      }),
      root,
    );

    const zone = root.querySelector('.nc-file-upload-zone');
    zone.dispatchEvent({
      type: 'drop',
      dataTransfer: {
        files: [
          { name: 'report.txt', size: 128, type: 'text/csv; charset=utf-8' },
          { name: 'payload.bin', size: 64, type: 'application/json; charset=utf-8' },
          { name: 'denied.bin', size: 32, type: 'application/octet-stream' },
        ],
      },
    });

    assert.deepEqual(
      added.map((f) => f.name),
      ['report.txt', 'payload.bin'],
    );
    assert.equal(errors.length, 1);
    render(null, root);
  });
});

test('NcDatepicker: updateTime initializes null values at midnight (not wall-clock) and respects minDate (M-41)', async () => {
  await withMockBrowser(({ root }) => {
    // 1. time mode with null value: increasing hour yields 01:00 (minutes stay 00 regardless of wall-clock time)
    const timeVal = signal(null);
    render(
      h(NcDatepicker, {
        mode: 'time',
        value: timeVal,
        minuteStep: 15,
        onChange: (iso) => (timeVal.value = iso),
      }),
      root,
    );
    root.querySelector('.nc-datepicker-trigger').dispatchEvent({ type: 'click' });
    root.querySelector('[aria-label="Increase hour"]').dispatchEvent({ type: 'click' });
    assert.equal(timeVal.value, '01:00', 'Null time +1 hour must initialize at 00:00 and emit 01:00');
    render(null, root);

    // 2. time mode with null value: increasing minute yields 00:15 (hours stay 00 regardless of wall-clock time)
    const minOnlyVal = signal(null);
    render(
      h(NcDatepicker, {
        mode: 'time',
        value: minOnlyVal,
        minuteStep: 15,
        onChange: (iso) => (minOnlyVal.value = iso),
      }),
      root,
    );
    root.querySelector('.nc-datepicker-trigger').dispatchEvent({ type: 'click' });
    root.querySelector('[aria-label="Increase minute"]').dispatchEvent({ type: 'click' });
    assert.equal(minOnlyVal.value, '00:15', 'Null time +15 minutes must initialize at 00:00 and emit 00:15');
    render(null, root);

    // 3. datetime mode with null value and active future min bound: initializes at minDate midnight
    const dtMinVal = signal(null);
    render(
      h(NcDatepicker, {
        mode: 'datetime',
        value: dtMinVal,
        min: '2099-05-10',
        onChange: (iso) => (dtMinVal.value = iso),
      }),
      root,
    );
    root.querySelector('.nc-datepicker-trigger').dispatchEvent({ type: 'click' });
    root.querySelector('[aria-label="Increase hour"]').dispatchEvent({ type: 'click' });
    assert.equal(dtMinVal.value, '2099-05-10T01:00', 'Null datetime with future min must seed from minDate midnight');
    render(null, root);
  });
});

test('NcTree: handleRowKeyDown ignores keyboard events from interactive controls inside renderNode (M-43)', async () => {
  await withMockBrowser(({ root, document }) => {
    const selected = [];
    const checked = [];
    render(
      h(NcTree, {
        checkable: true,
        nodes: [
          { id: 'n1', label: 'Node 1' },
          { id: 'n2', label: 'Node 2' },
        ],
        onSelect: (node) => selected.push(node.id),
        onCheck: (ids) => checked.push(ids),
        renderNode: (node) =>
          node.id === 'n1'
            ? h(
                'div',
                { class: 'custom-node-controls' },
                h('input', { type: 'text', class: 'tree-inline-input', value: 'abc' }),
                h('textarea', { class: 'tree-inline-textarea' }),
                h('select', { class: 'tree-inline-select' }),
                h('button', { type: 'button', class: 'tree-inline-btn' }, h('span', { class: 'btn-inner' }, 'Edit')),
                h('a', { href: '/docs', class: 'tree-inline-link' }, 'Open'),
                h('div', { contenteditable: 'true', class: 'tree-inline-ce' }, 'Editable'),
              )
            : node.label,
      }),
      root,
    );

    const interactiveEls = [
      root.querySelector('.tree-inline-input'),
      root.querySelector('.tree-inline-textarea'),
      root.querySelector('.tree-inline-select'),
      root.querySelector('.btn-inner'),
      root.querySelector('.tree-inline-link'),
      root.querySelector('.tree-inline-ce'),
    ];
    for (const el of interactiveEls) {
      assert.ok(el);
      for (const key of ['ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End', 'Enter', ' ']) {
        const notPrevented = el.dispatchEvent({ type: 'keydown', key });
        assert.equal(notPrevented, true, `NcTree must not preventDefault "${key}" from ${el.className}`);
      }
    }
    assert.equal(selected.length, 0);
    assert.equal(checked.length, 0);

    // Direct keydown on the treeitem row itself STILL navigates focus to n2
    const rows = root.querySelectorAll('[role="treeitem"]');
    rows[0].focus();
    rows[0].dispatchEvent({ type: 'keydown', key: 'ArrowDown' });
    assert.equal(document.activeElement, rows[1]);
    render(null, root);
  });
});

test('NcAutocomplete: inherits field.required and coerces non-string option descriptions safely', async () => {
  const inheritedSsr = renderToString(
    h(
      NcField,
      { label: 'Region', required: true },
      h(NcAutocomplete, { options: [{ value: 'eu', label: 'Europe', description: 42 }] }),
    ),
  );
  assert.match(inheritedSsr, /<input[^>]*required/);

  const overriddenSsr = renderToString(
    h(
      NcField,
      { label: 'Region', required: true },
      h(NcAutocomplete, { required: false, options: ['Europe'] }),
    ),
  );
  assert.doesNotMatch(overriddenSsr, /<input[^>]*\brequired\b/);

  await withMockBrowser(({ root }) => {
    render(
      h(NcAutocomplete, {
        options: [
          { value: 'a', label: 'Alpha', description: 404 },
          { value: 'b', label: 'Beta', description: 0 },
          { value: 'c', label: 'Gamma', description: null },
        ],
      }),
      root,
    );
    const input = root.querySelector('input.nc-input');
    input.value = '404';
    input.dispatchEvent({ type: 'input', target: input });
    const opts = root.querySelectorAll('.nc-select-option');
    assert.equal(opts.length, 1);
    assert.equal(opts[0].textContent, 'Alpha');
    render(null, root);
  });
});

test('NcDatepicker: M-30 regression — empty initial value with non-zero min time (and sub-hour window) does not deadlock', async () => {
  await withMockBrowser(({ root }) => {
    // 1. mode="time" with sub-hour window min="09:30" max="09:45" and value=null
    const timeVal = signal(null);
    render(
      h(NcDatepicker, {
        mode: 'time',
        value: timeVal,
        min: '09:30',
        max: '09:45',
        onChange: (iso) => (timeVal.value = iso),
      }),
      root,
    );
    root.querySelector('.nc-datepicker-trigger').dispatchEvent({ type: 'click' });

    // Increase hour from empty seeds into valid window (09:30)
    root.querySelector('[aria-label="Increase hour"]').dispatchEvent({ type: 'click' });
    assert.equal(timeVal.value, '09:30', 'Increase hour from null with min="09:30" must not deadlock');

    // Reset to null -> Decrease hour seeds at max boundary (09:45)
    timeVal.value = null;
    root.querySelector('[aria-label="Decrease hour"]').dispatchEvent({ type: 'click' });
    assert.equal(timeVal.value, '09:45');

    // Reset to null -> Increase minute seeds into valid window (09:30)
    timeVal.value = null;
    root.querySelector('[aria-label="Increase minute"]').dispatchEvent({ type: 'click' });
    assert.equal(timeVal.value, '09:30');

    // Reset to null -> typing boundary hour "09" clamps untouched minute to 30 -> "09:30"
    timeVal.value = null;
    const hourInput = root.querySelector('[aria-label="Hour"]');
    hourInput.value = '09';
    hourInput.dispatchEvent({ type: 'change', target: hourInput });
    assert.equal(timeVal.value, '09:30', 'Typing boundary hour 09 from null must clamp minute to min (09:30)');

    // Reset to null -> typing valid minute "40" seeds untouched hour to 09 -> "09:40"
    timeVal.value = null;
    const minInput = root.querySelector('[aria-label="Minute"]');
    minInput.value = '40';
    minInput.dispatchEvent({ type: 'change', target: minInput });
    assert.equal(timeVal.value, '09:40', 'Typing valid minute 40 from null must seed hour from minDate (09:40)');

    // Reset to null -> typing impossible hour "08" or impossible minute "50" is still rejected
    timeVal.value = null;
    hourInput.value = '08';
    hourInput.dispatchEvent({ type: 'change', target: hourInput });
    assert.equal(timeVal.value, null);
    minInput.value = '50';
    minInput.dispatchEvent({ type: 'change', target: minInput });
    assert.equal(timeVal.value, null);
    render(null, root);

    // 2. mode="datetime" with empty initial value and future min/max time window
    const dtVal = signal(null);
    render(
      h(NcDatepicker, {
        mode: 'datetime',
        value: dtVal,
        min: '2099-05-10T09:30',
        max: '2099-05-10T09:45',
        onChange: (iso) => (dtVal.value = iso),
      }),
      root,
    );
    root.querySelector('.nc-datepicker-trigger').dispatchEvent({ type: 'click' });
    root.querySelector('[aria-label="Increase hour"]').dispatchEvent({ type: 'click' });
    assert.equal(dtVal.value, '2099-05-10T09:30');

    dtVal.value = null;
    const dtHour = root.querySelector('[aria-label="Hour"]');
    dtHour.value = '09';
    dtHour.dispatchEvent({ type: 'change', target: dtHour });
    assert.equal(dtVal.value, '2099-05-10T09:30');

    dtVal.value = null;
    const dtMin = root.querySelector('[aria-label="Minute"]');
    dtMin.value = '40';
    dtMin.dispatchEvent({ type: 'change', target: dtMin });
    assert.equal(dtVal.value, '2099-05-10T09:40');
    render(null, root);
  });
});

test('NcDatepicker: M-20 regression — panel mousedown prevents editable input blur-commit on day/nav/footer clicks while keeping time spinner inputs focusable', async () => {
  await withMockBrowser(({ root }) => {
    // 1. Date mode: typing draft text then mousedown + click on calendar day, nav, or footer Clear prevents blur-commit
    const emitted = [];
    const valSig = signal('2026-06-15');
    render(
      h(NcDatepicker, {
        value: valSig,
        clearable: true,
        showFooter: true,
        onChange: (iso) => {
          emitted.push(iso);
          valSig.value = iso;
        },
      }),
      root,
    );

    const input = root.querySelector('.nc-datepicker-trigger-input');
    const trigger = root.querySelector('.nc-datepicker-trigger');
    trigger.dispatchEvent({ type: 'click' });

    // User types a different month into editable input (creating a non-null draftText)
    input.value = '2026-09-20';
    input.dispatchEvent({ type: 'input', target: input });

    // Mousedown on a day button in the panel must call preventDefault() so input.onBlur never shifts the grid or emits draft
    const targetDay = root
      .querySelectorAll('.nc-datepicker-day')
      .find((el) => el.getAttribute('data-date') === '2026-06-18');
    assert.ok(targetDay, 'Expected 2026-06-18 day cell in June 2026 panel');
    const dayMouseDownNotPrevented = targetDay.dispatchEvent({ type: 'mousedown' });
    assert.equal(dayMouseDownNotPrevented, false, 'mousedown on calendar day must call preventDefault()');

    // Because mousedown was prevented, blur does not fire; click selects 2026-06-18 directly with a single onChange
    targetDay.dispatchEvent({ type: 'click' });
    assert.deepEqual(emitted, ['2026-06-18'], 'Must emit only clicked day without spurious draft blur-commit');

    // Reopen panel, type new draft, verify Next month button & footer Clear button also prevent mousedown default
    trigger.dispatchEvent({ type: 'click' });
    input.value = '2026-11-05';
    input.dispatchEvent({ type: 'input', target: input });

    const nextBtn = root.querySelector('[aria-label="Next month"]');
    assert.ok(nextBtn);
    assert.equal(nextBtn.dispatchEvent({ type: 'mousedown' }), false, 'mousedown on nav button must call preventDefault()');
    nextBtn.dispatchEvent({ type: 'click' });
    assert.equal(emitted.length, 1, 'Navigating month must not trigger blur-commit onChange');

    const footerClearBtn = root
      .querySelector('.nc-datepicker-footer')
      .querySelectorAll('button')
      .find((b) => b.textContent.trim() === 'Clear');
    assert.ok(footerClearBtn);
    assert.equal(footerClearBtn.dispatchEvent({ type: 'mousedown' }), false, 'mousedown on footer Clear must call preventDefault()');
    footerClearBtn.dispatchEvent({ type: 'click' });
    assert.deepEqual(emitted, ['2026-06-18', null], 'Clicking footer Clear must emit null without spurious draft commit');
    render(null, root);

    // 2. Datetime mode: Hour & Minute numeric <input> spinners remain focusable (mousedown NOT prevented), while spinner buttons ARE prevented
    const dtVal = signal('2026-06-15T10:30');
    render(
      h(NcDatepicker, {
        mode: 'datetime',
        value: dtVal,
        onChange: (iso) => (dtVal.value = iso),
      }),
      root,
    );
    root.querySelector('.nc-datepicker-trigger').dispatchEvent({ type: 'click' });

    const hourInput = root.querySelector('[aria-label="Hour"]');
    const minuteInput = root.querySelector('[aria-label="Minute"]');
    const incHourBtn = root.querySelector('[aria-label="Increase hour"]');
    assert.ok(hourInput && minuteInput && incHourBtn);

    assert.equal(
      hourInput.dispatchEvent({ type: 'mousedown' }),
      true,
      'mousedown on Hour <input> spinner must NOT be preventDefault()ed so user can focus it',
    );
    assert.equal(
      minuteInput.dispatchEvent({ type: 'mousedown' }),
      true,
      'mousedown on Minute <input> spinner must NOT be preventDefault()ed so user can focus it',
    );
    assert.equal(
      incHourBtn.dispatchEvent({ type: 'mousedown' }),
      false,
      'mousedown on Increase hour button must call preventDefault()',
    );
    render(null, root);
  });
});
