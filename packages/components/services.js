// @ts-check
/**
 * @nulweld/components — Theme, Dialog, and Toast services + plugin factory
 * Zero dependencies; imports only core primitives from ../core/index.js.
 */

import { signal, effect, createToken, inject, VERSION } from '../core/index.js';

export const THEME_TOKEN = createToken('@nulweld/components:theme');
export const DIALOG_TOKEN = createToken('@nulweld/components:dialog');
export const TOAST_TOKEN = createToken('@nulweld/components:toast');

const VALID_TOAST_STATUSES = new Set(['info', 'success', 'warning', 'danger']);
const VALID_DIALOG_SIZES = new Set(['sm', 'md', 'lg', 'xl']);
const VALID_THEME_NAME_RE = /^[a-zA-Z0-9_-]+$/;

/**
 * Normalize and validate a theme name against `/^[a-zA-Z0-9_-]+$/`.
 * Falls back to `'default'` when empty or containing invalid characters (e.g. spaces).
 * @param {unknown} themeName
 * @returns {string}
 */
function normalizeThemeName(themeName) {
  const candidate = String(themeName ?? '').trim();
  if (!candidate || !VALID_THEME_NAME_RE.test(candidate)) {
    return 'default';
  }
  return candidate;
}

/**
 * Safely read an injected token without throwing when rendered outside an app
 * (e.g. standalone SSR renderToString calls).
 * @param {symbol} token
 */
export function tryInject(token) {
  return inject(token, { optional: true }) ?? null;
}

/**
 * Synchronizes `.nc-theme-<name>` on `document.documentElement` when running in a browser.
 * @param {string} themeName
 */
export function applyThemeClass(themeName) {
  if (typeof document === 'undefined' || !document.documentElement) return;
  const el = document.documentElement;
  const normalized = normalizeThemeName(themeName);
  const nextClass = `nc-theme-${normalized}`;

  if (el.classList) {
    const existing =
      typeof el.classList[Symbol.iterator] === 'function'
        ? Array.from(el.classList)
        : String(el.className || '')
            .split(/\s+/)
            .filter(Boolean);
    for (const cls of existing) {
      if (cls.startsWith('nc-theme-') && cls !== nextClass) {
        el.classList.remove(cls);
      }
    }
    el.classList.add(nextClass);
  } else {
    const parts = String(el.className || '')
      .split(/\s+/)
      .filter((c) => c && !c.startsWith('nc-theme-'));
    parts.push(nextClass);
    el.className = parts.join(' ');
  }

  if (el.dataset) {
    el.dataset.ncTheme = normalized;
  }
}

/**
 * Creates a reactive theme service managing light (`default`) and `dark` (or custom) themes.
 * @param {string} [initialTheme='default']
 * @param {{ applyDom?: boolean }} [options]
 */
export function createThemeService(initialTheme = 'default', options = {}) {
  const initial = normalizeThemeName(initialTheme);
  const applyDom = options.applyDom !== false;
  const theme = signal(initial);

  /** @param {string} name */
  function setTheme(name) {
    const next = normalizeThemeName(name);
    theme.value = next;
    if (applyDom) {
      applyThemeClass(next);
    }
  }

  function toggleTheme() {
    const current = theme.peek();
    setTheme(current === 'dark' ? 'default' : 'dark');
  }

  return {
    theme,
    setTheme,
    toggleTheme,
  };
}

/**
 * Creates a reactive native `<dialog>` manager service.
 */
export function createDialogService() {
  let nextId = 0;
  const dialogs = signal(/** @type {any[]} */ ([]));

  /**
   * @param {{
   *   title?: string,
   *   content?: any,
   *   footer?: any,
   *   size?: 'sm' | 'md' | 'lg' | 'xl',
   *   onClose?: (result?: any) => void,
   *   closeOnBackdrop?: boolean,
   *   closeOnEscape?: boolean,
   *   confirmOptions?: any
   * }} [options]
   */
  function open(options = {}) {
    const id = `nc-dialog-${++nextId}`;
    const size = VALID_DIALOG_SIZES.has(options.size || 'md')
      ? options.size || 'md'
      : 'md';
    let closed = false;

    /** @param {any} [result] */
    function close(result) {
      if (closed) return;
      closed = true;
      dialogs.value = dialogs.peek().filter((d) => d.id !== id);
      if (typeof options.onClose === 'function') {
        options.onClose(result);
      }
    }

    const entry = {
      id,
      title: options.title ?? '',
      content: options.content ?? null,
      footer: options.footer ?? null,
      size,
      closeOnBackdrop: options.closeOnBackdrop !== false,
      closeOnEscape: options.closeOnEscape !== false,
      confirmOptions: options.confirmOptions ?? null,
      close,
    };

    dialogs.value = [...dialogs.peek(), entry];
    return { id, close };
  }

  /**
   * Opens a confirmation dialog and resolves to `true` (confirmed) or `false` (cancelled/dismissed).
   * @param {{
   *   title?: string,
   *   message?: string,
   *   confirmText?: string,
   *   cancelText?: string,
   *   status?: 'primary' | 'secondary' | 'success' | 'warning' | 'danger' | 'info',
   *   size?: 'sm' | 'md' | 'lg' | 'xl',
   *   closeOnBackdrop?: boolean,
   *   closeOnEscape?: boolean
   * }} [options]
   * @returns {Promise<boolean>}
   */
  function confirm(options = {}) {
    const {
      title = 'Confirm',
      message = '',
      confirmText = 'Confirm',
      cancelText = 'Cancel',
      status = 'primary',
      size = 'sm',
      closeOnBackdrop,
      closeOnEscape,
    } = options;

    return new Promise((resolve) => {
      let settled = false;
      /** @param {boolean} result */
      const settle = (result) => {
        if (settled) return;
        settled = true;
        resolve(Boolean(result));
      };

      open({
        title,
        size,
        closeOnBackdrop,
        closeOnEscape,
        content: null,
        confirmOptions: {
          message,
          confirmText,
          cancelText,
          status,
          settle,
        },
        onClose: (result) => settle(result === true),
      });
    });
  }

  function closeAll() {
    const current = [...dialogs.peek()];
    let firstError;
    let hasError = false;
    for (const entry of current) {
      try {
        entry.close(undefined);
      } catch (err) {
        if (!hasError) {
          hasError = true;
          firstError = err;
        }
      }
    }
    if (hasError) {
      throw firstError;
    }
  }

  return {
    open,
    confirm,
    closeAll,
    dialogs,
  };
}

/**
 * Creates a reactive toast notification service with hover/focus pause & resume support.
 */
export function createToastService() {
  let nextId = 0;
  const toasts = signal(/** @type {any[]} */ ([]));
  /** @type {Map<string, { timer: any, remainingMs: number, startedAt: number, paused: boolean }>} */
  const timers = new Map();

  /** @param {string} id @param {number} delayMs */
  function scheduleDismiss(id, delayMs) {
    const timer = setTimeout(() => dismiss(id), delayMs);
    if (timer && typeof timer === 'object' && typeof timer.unref === 'function') {
      timer.unref();
    }
    return timer;
  }

  /** @param {string} id */
  function dismiss(id) {
    const entry = timers.get(id);
    if (entry !== undefined) {
      if (entry.timer !== null) clearTimeout(entry.timer);
      timers.delete(id);
    }
    const list = toasts.peek();
    if (list.some((t) => t.id === id)) {
      toasts.value = list.filter((t) => t.id !== id);
    }
  }

  /**
   * Pause the auto-dismiss timer for a toast (e.g. on pointer hover or keyboard focus).
   * Idempotent when called multiple times before `resume(id)`.
   * @param {string} id
   */
  function pause(id) {
    const entry = timers.get(id);
    if (!entry || entry.paused) return;
    if (entry.timer !== null) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
    const elapsed = Math.max(0, Date.now() - entry.startedAt);
    entry.remainingMs = Math.max(0, entry.remainingMs - elapsed);
    entry.paused = true;
  }

  /**
   * Resume a paused toast timer with its remaining duration (dismissing immediately if expired).
   * @param {string} id
   */
  function resume(id) {
    const entry = timers.get(id);
    if (!entry || !entry.paused) return;
    entry.paused = false;
    if (entry.remainingMs <= 0) {
      dismiss(id);
      return;
    }
    entry.startedAt = Date.now();
    entry.timer = scheduleDismiss(id, entry.remainingMs);
  }

  /**
   * @param {string | {
   *   message: string,
   *   title?: string,
   *   status?: 'info' | 'success' | 'warning' | 'danger',
   *   durationMs?: number
   * }} options
   * @returns {string}
   */
  function show(options) {
    const opts = typeof options === 'string' ? { message: options } : options || { message: '' };
    const id = `nc-toast-${++nextId}`;
    const status = VALID_TOAST_STATUSES.has(opts.status || 'info')
      ? opts.status || 'info'
      : 'info';
    const durationMs = opts.durationMs === undefined ? 4000 : Number(opts.durationMs);

    const toast = {
      id,
      message: opts.message ?? '',
      title: opts.title ?? '',
      status,
      durationMs,
      createdAt: Date.now(),
    };

    toasts.value = [...toasts.peek(), toast];

    if (durationMs > 0 && Number.isFinite(durationMs)) {
      timers.set(id, {
        timer: scheduleDismiss(id, durationMs),
        remainingMs: durationMs,
        startedAt: Date.now(),
        paused: false,
      });
    }

    return id;
  }

  function clear() {
    for (const entry of timers.values()) {
      if (entry.timer !== null) clearTimeout(entry.timer);
    }
    timers.clear();
    if (toasts.peek().length > 0) {
      toasts.value = [];
    }
  }

  return {
    show,
    dismiss,
    pause,
    resume,
    clear,
    toasts,
  };
}

/**
 * Nulweld Components plugin factory for `@nulweld/components`.
 * Adopts `@nulweld/styles` CSS, synchronizes `.nc-theme-*` on `document.documentElement`,
 * and provides `THEME_TOKEN`, `DIALOG_TOKEN`, and `TOAST_TOKEN`.
 *
 * @param {{ theme?: string, stylesHref?: string | null }} [options]
 */
export function nulweldComponents({
  theme = 'default',
  stylesHref = '/packages/styles/nulweld-styles.css',
} = {}) {
  return {
    name: '@nulweld/components',
    version: VERSION,
    styles: stylesHref ? [stylesHref] : [],
    /**
     * @param {any} app
     * @param {{ theme?: string }} [installOptions]
     */
    install(app, installOptions) {
      const initialTheme = installOptions?.theme ?? theme;
      const themeService = createThemeService(initialTheme, { applyDom: false });
      const dialogService = createDialogService();
      const toastService = createToastService();

      app.provide(THEME_TOKEN, themeService);
      app.provide(DIALOG_TOKEN, dialogService);
      app.provide(TOAST_TOKEN, toastService);

      const disposeThemeEffect = effect(() => {
        applyThemeClass(themeService.theme.value);
      });

      return () => {
        disposeThemeEffect();
        toastService.clear();
        dialogService.closeAll();
      };
    },
  };
}

/**
 * @deprecated Use `nulweldComponents()` instead.
 */
export const nulweldUI = nulweldComponents;
