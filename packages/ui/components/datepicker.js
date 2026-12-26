// @ts-check
/**
 * @nulweld/ui — RcDatepicker (`<rc-datepicker>`).
 * 1:1 Resolve Components date / datetime / time picker with days/months/years views,
 * keyboard grid navigation, min/max/disabledDate constraints, FieldContext, and fixed overlay.
 * Zero external dependencies; browser-safe.
 */

import { h, useContext, useState, useEffect, useRef } from '../../core/index.js';
import {
  cx,
  unwrap,
  isSignalLike,
  useUiId,
  computeFixedOverlayStyle,
  collectElements,
  FieldContext,
} from './shared.js';
import { RcIcon } from './icon.js';
import { RcButton } from './button.js';

/**
 * Pad integer to 2 digits.
 * @param {number} n
 * @returns {string}
 */
function pad2(n) {
  return String(Math.trunc(n)).padStart(2, '0');
}

/**
 * Pad year to 4 digits.
 * @param {number} n
 * @returns {string}
 */
function pad4(n) {
  return String(Math.trunc(n)).padStart(4, '0');
}

/**
 * Format a Date to local ISO date key `YYYY-MM-DD`.
 * @param {Date} d
 * @returns {string}
 */
function toDateKey(d) {
  return `${pad4(d.getFullYear())}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

/**
 * Format a Date to the component's canonical emitted ISO value string.
 * @param {Date} d
 * @param {'date' | 'datetime' | 'time'} mode
 * @returns {string}
 */
function formatIsoValue(d, mode) {
  if (mode === 'time') {
    return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  }
  if (mode === 'datetime') {
    return `${toDateKey(d)}T${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  }
  return toDateKey(d);
}

/**
 * Parse a `Date | string | null | undefined` safely in local time (avoiding UTC midnight shift).
 * @param {any} input
 * @param {'date' | 'datetime' | 'time'} [mode='date']
 * @returns {Date | null}
 */
function parseDateValue(input, mode = 'date') {
  if (input === null || input === undefined || input === '') return null;
  if (input instanceof Date) {
    return Number.isNaN(input.getTime()) ? null : new Date(input.getTime());
  }
  if (typeof input !== 'string') return null;
  const trimmed = input.trim();
  if (!trimmed) return null;

  // Time-only HH:mm or HH:mm:ss (only accepted in time mode)
  if (mode === 'time') {
    const timeMatch = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(trimmed);
    if (timeMatch) {
      const hh = Number(timeMatch[1]);
      const mm = Number(timeMatch[2]);
      if (hh >= 0 && hh <= 23 && mm >= 0 && mm <= 59) {
        return new Date(2000, 0, 1, hh, mm, 0, 0);
      }
      return null;
    }
  }

  // ISO YYYY-MM-DD or YYYY-MM-DD[T ]HH:mm(:ss)?
  const isoMatch = /^(\d{4})-(\d{1,2})-(\d{1,2})(?:[T ](\d{1,2}):(\d{2})(?::(\d{2}))?)?$/.exec(trimmed);
  if (isoMatch) {
    const y = Number(isoMatch[1]);
    const mo = Number(isoMatch[2]);
    const da = Number(isoMatch[3]);
    const hh = isoMatch[4] !== undefined ? Number(isoMatch[4]) : 0;
    const mm = isoMatch[5] !== undefined ? Number(isoMatch[5]) : 0;
    if (mo < 1 || mo > 12 || da < 1 || da > 31 || hh < 0 || hh > 23 || mm < 0 || mm > 59) {
      return null;
    }
    const candidate = new Date(y, mo - 1, da, hh, mm, 0, 0);
    if (
      candidate.getFullYear() !== y ||
      candidate.getMonth() !== mo - 1 ||
      candidate.getDate() !== da
    ) {
      return null;
    }
    return candidate;
  }

  if (mode === 'time') return null;
  const fallback = new Date(trimmed);
  return Number.isNaN(fallback.getTime()) ? null : fallback;
}

/**
 * Add `deltaMonths` to a local Date while clamping day to the target month's last day
 * (e.g. Jan 31 + 1 month -> Feb 28 instead of rolling over to Mar 3).
 * @param {Date} date
 * @param {number} deltaMonths
 * @returns {Date}
 */
function addMonthsClamped(date, deltaMonths) {
  const targetFirst = new Date(date.getFullYear(), date.getMonth() + deltaMonths, 1);
  const lastDay = new Date(targetFirst.getFullYear(), targetFirst.getMonth() + 1, 0).getDate();
  return new Date(targetFirst.getFullYear(), targetFirst.getMonth(), Math.min(date.getDate(), lastDay));
}

/**
 * Compare two dates by calendar day only (-1, 0, 1).
 * @param {Date} a
 * @param {Date} b
 * @returns {number}
 */
function compareDay(a, b) {
  const ay = a.getFullYear();
  const by = b.getFullYear();
  if (ay !== by) return ay < by ? -1 : 1;
  const am = a.getMonth();
  const bm = b.getMonth();
  if (am !== bm) return am < bm ? -1 : 1;
  const ad = a.getDate();
  const bd = b.getDate();
  if (ad !== bd) return ad < bd ? -1 : 1;
  return 0;
}

const DEFAULT_WEEKDAYS = ['Su', 'Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa'];
const DEFAULT_MONTHS_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const DEFAULT_MONTHS_LONG = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
];

/**
 * Localized weekday labels starting on `firstDayOfWeek` (`0` Sun or `1` Mon).
 * @param {number} firstDayOfWeek
 * @param {string | undefined} locale
 * @returns {string[]}
 */
function getWeekdayLabels(firstDayOfWeek, locale) {
  const start = firstDayOfWeek === 0 ? 0 : 1;
  if (locale && typeof Intl !== 'undefined' && typeof Intl.DateTimeFormat === 'function') {
    try {
      const fmt = new Intl.DateTimeFormat(locale, { weekday: 'short' });
      return Array.from({ length: 7 }, (_, i) => {
        const dayOffset = (start + i) % 7;
        return fmt.format(new Date(2024, 0, 7 + dayOffset)); // 2024-01-07 is Sunday
      });
    } catch {
      // Fallback to English short labels
    }
  }
  return Array.from({ length: 7 }, (_, i) => DEFAULT_WEEKDAYS[(start + i) % 7]);
}

/**
 * Localized month label.
 * @param {number} monthIndex 0..11
 * @param {'short' | 'long'} style
 * @param {string | undefined} locale
 * @returns {string}
 */
function getMonthLabel(monthIndex, style, locale) {
  if (locale && typeof Intl !== 'undefined' && typeof Intl.DateTimeFormat === 'function') {
    try {
      return new Intl.DateTimeFormat(locale, { month: style }).format(new Date(2024, monthIndex, 1));
    } catch {
      // Fallback
    }
  }
  return style === 'short' ? DEFAULT_MONTHS_SHORT[monthIndex] : DEFAULT_MONTHS_LONG[monthIndex];
}

/**
 * 1:1 Resolve `<rc-datepicker>` supporting `date`, `datetime`, and `time` modes.
 *
 * @param {{
 *   id?: string,
 *   name?: string,
 *   value?: Date | string | null | { value: Date | string | null, peek: () => Date | string | null },
 *   defaultValue?: Date | string | null,
 *   mode?: 'date' | 'datetime' | 'time',
 *   min?: Date | string,
 *   max?: Date | string,
 *   disabledDate?: (date: Date) => boolean,
 *   minuteStep?: number,
 *   firstDayOfWeek?: 0 | 1,
 *   locale?: string,
 *   format?: (date: Date) => string,
 *   placeholder?: string,
 *   size?: 'sm' | 'md' | 'lg',
 *   status?: 'default' | 'success' | 'warning' | 'danger',
 *   disabled?: boolean | { value: boolean, peek: () => boolean },
 *   editable?: boolean,
 *   clearable?: boolean,
 *   showToday?: boolean,
 *   showFooter?: boolean,
 *   clearAriaLabel?: string,
 *   panelAriaLabel?: string,
 *   onChange?: (value: string | null, date: Date | null) => void,
 *   class?: string,
 *   className?: string,
 *   [key: string]: any
 * }} [props]
 */
export function RcDatepicker(props = {}) {
  const {
    id,
    name,
    value,
    defaultValue = null,
    mode = 'date',
    min,
    max,
    disabledDate,
    minuteStep = 1,
    firstDayOfWeek = 1,
    locale,
    format,
    placeholder,
    size = 'md',
    status = 'default',
    disabled = false,
    editable = true,
    clearable = true,
    showToday = true,
    showFooter,
    clearAriaLabel = 'Clear date',
    panelAriaLabel,
    onChange,
    class: cls,
    className,
    ...rest
  } = props;

  const field = useContext(FieldContext);
  const hostRef = useRef(/** @type {any} */ (null));
  const triggerRef = useRef(/** @type {any} */ (null));
  const inputRef = useRef(/** @type {any} */ (null));
  const panelRef = useRef(/** @type {any} */ (null));
  const uid = useUiId('rc-dp');
  const panelId = `${uid}-panel`;

  const isDisabled = Boolean(unwrap(disabled));
  const isSignalValue = isSignalLike(value);
  const isControlled = value !== undefined && (isSignalValue || typeof onChange === 'function');
  const minDate = parseDateValue(unwrap(min), mode);
  const maxDate = parseDateValue(unwrap(max), mode);
  const stepMin = Math.max(1, Math.min(30, Math.trunc(Number(minuteStep) || 1)));
  const resolvedShowFooter = showFooter !== undefined ? Boolean(showFooter) : mode !== 'time';
  const defaultPlaceholder =
    placeholder !== undefined
      ? placeholder
      : mode === 'time'
        ? 'HH:mm'
        : mode === 'datetime'
          ? 'YYYY-MM-DD HH:mm'
          : 'YYYY-MM-DD';

  const initialDate = parseDateValue(value !== undefined ? unwrap(value) : defaultValue, mode);
  const now = new Date();
  const baseDate = initialDate || now;

  const [internalDate, setInternalDate] = useState(/** @type {Date | null} */ (initialDate));
  const [open, setOpen] = useState(false);
  const [viewMode, setViewMode] = useState(/** @type {'days' | 'months' | 'years'} */ ('days'));
  const [viewYear, setViewYear] = useState(baseDate.getFullYear());
  const [viewMonth, setViewMonth] = useState(baseDate.getMonth());
  const [focusedDate, setFocusedDate] = useState(
    () => new Date(baseDate.getFullYear(), baseDate.getMonth(), baseDate.getDate()),
  );
  const [draftText, setDraftText] = useState(/** @type {string | null} */ (null));
  const [overlayStyle, setOverlayStyle] = useState(
    /** @type {Record<string, string | number> | null} */ (null),
  );

  const selectedDate = isControlled ? parseDateValue(unwrap(value), mode) : internalDate;
  const isOpen = open && !isDisabled;

  /** @param {Date | null} d */
  function formatDisplay(d) {
    if (!d) return '';
    if (typeof format === 'function') return String(format(d));
    if (locale && !editable && typeof Intl !== 'undefined' && typeof Intl.DateTimeFormat === 'function') {
      try {
        const opts =
          mode === 'time'
            ? { hour: '2-digit', minute: '2-digit' }
            : mode === 'datetime'
              ? { year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }
              : { year: 'numeric', month: 'short', day: 'numeric' };
        return new Intl.DateTimeFormat(locale, /** @type {any} */ (opts)).format(d);
      } catch {
        // Fallback
      }
    }
    if (mode === 'datetime') {
      return `${toDateKey(d)} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
    }
    return formatIsoValue(d, mode);
  }

  /** @param {Date} d */
  function isDayDisabled(d) {
    if (minDate && compareDay(d, minDate) < 0) return true;
    if (maxDate && compareDay(d, maxDate) > 0) return true;
    if (typeof disabledDate === 'function' && Boolean(disabledDate(d))) return true;
    return false;
  }

  function focusTrigger() {
    const target = editable && inputRef.current ? inputRef.current : triggerRef.current;
    if (target && typeof target.focus === 'function') {
      target.focus();
    }
  }

  /** @param {Date} target */
  function focusDayCell(target) {
    const panel = panelRef.current;
    if (!panel) return;
    const key = toDateKey(target);
    const cell = collectElements(panel, (el) => el.getAttribute('data-date') === key)[0];
    if (cell && !cell.disabled && typeof cell.focus === 'function') {
      cell.focus();
      return;
    }
    const grid = collectElements(panel, (el) => String(el.className || '').includes('rc-datepicker-days'))[0];
    if (grid && typeof grid.focus === 'function') {
      grid.focus();
    }
  }

  /**
   * Commit a new date or null.
   * @param {Date | null} nextDate
   * @param {boolean} [shouldClose=false]
   */
  function commitDate(nextDate, shouldClose = false) {
    if (nextDate && mode !== 'time' && isDayDisabled(nextDate)) return;
    setDraftText(null);
    if (!isControlled) {
      setInternalDate(nextDate);
    }
    if (nextDate) {
      setViewYear(nextDate.getFullYear());
      setViewMonth(nextDate.getMonth());
      setFocusedDate(new Date(nextDate.getFullYear(), nextDate.getMonth(), nextDate.getDate()));
    }
    if (typeof onChange === 'function') {
      onChange(nextDate ? formatIsoValue(nextDate, mode) : null, nextDate ? new Date(nextDate.getTime()) : null);
    }
    if (shouldClose) {
      setOpen(false);
      focusTrigger();
    }
  }

  function openPanel() {
    if (isDisabled) return;
    const anchor = selectedDate || new Date();
    setViewYear(anchor.getFullYear());
    setViewMonth(anchor.getMonth());
    setFocusedDate(new Date(anchor.getFullYear(), anchor.getMonth(), anchor.getDate()));
    setViewMode('days');
    setOpen(true);
  }

  /** @param {boolean} [restoreFocus=false] */
  function closePanel(restoreFocus = false) {
    setOpen(false);
    if (restoreFocus) focusTrigger();
  }

  // Close when disabled becomes true
  useEffect(() => {
    if (isDisabled && open) {
      setOpen(false);
    }
  }, [isDisabled, open]);

  // Fixed overlay positioning to escape overflow:hidden cards/dialogs
  useEffect(() => {
    if (!isOpen) {
      setOverlayStyle(null);
      return;
    }
    const updatePos = () => {
      setOverlayStyle(computeFixedOverlayStyle(triggerRef.current || hostRef.current, { minSpace: 280 }));
    };
    updatePos();
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('scroll', updatePos, true);
      window.addEventListener('resize', updatePos);
      return () => {
        if (typeof window.removeEventListener === 'function') {
          window.removeEventListener('scroll', updatePos, true);
          window.removeEventListener('resize', updatePos);
        }
      };
    }
  }, [isOpen]);

  // Outside click and Escape close
  useEffect(() => {
    if (!isOpen || typeof document === 'undefined' || typeof document.addEventListener !== 'function') {
      return;
    }
    /** @param {any} e */
    function onDocMouseDown(e) {
      const host = hostRef.current;
      if (host && typeof host.contains === 'function' && !host.contains(e.target)) {
        closePanel(false);
      }
    }
    document.addEventListener('mousedown', onDocMouseDown);
    return () => {
      if (typeof document.removeEventListener === 'function') {
        document.removeEventListener('mousedown', onDocMouseDown);
      }
    };
  }, [isOpen]);

  /** @param {Date} dayDate */
  function selectDay(dayDate) {
    if (isDayDisabled(dayDate)) return;
    const hours = selectedDate ? selectedDate.getHours() : 0;
    const mins = selectedDate ? selectedDate.getMinutes() : 0;
    const next = new Date(dayDate.getFullYear(), dayDate.getMonth(), dayDate.getDate(), hours, mins, 0, 0);
    commitDate(next, mode === 'date');
  }

  /**
   * Update hour or minute on current or fallback date.
   * @param {'hour' | 'minute'} unit
   * @param {number} nextVal
   */
  function updateTime(unit, nextVal) {
    const base = selectedDate ? new Date(selectedDate.getTime()) : new Date();
    if (unit === 'hour') {
      base.setHours(((nextVal % 24) + 24) % 24);
    } else {
      base.setMinutes(((nextVal % 60) + 60) % 60);
    }
    base.setSeconds(0, 0);
    commitDate(base, false);
  }

  /** @param {any} e */
  function handleDayGridKeyDown(e) {
    const key = e.key;
    if (key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      closePanel(true);
      return;
    }
    let next = null;
    if (key === 'ArrowLeft') {
      next = new Date(focusedDate.getFullYear(), focusedDate.getMonth(), focusedDate.getDate() - 1);
    } else if (key === 'ArrowRight') {
      next = new Date(focusedDate.getFullYear(), focusedDate.getMonth(), focusedDate.getDate() + 1);
    } else if (key === 'ArrowUp') {
      next = new Date(focusedDate.getFullYear(), focusedDate.getMonth(), focusedDate.getDate() - 7);
    } else if (key === 'ArrowDown') {
      next = new Date(focusedDate.getFullYear(), focusedDate.getMonth(), focusedDate.getDate() + 7);
    } else if (key === 'PageUp') {
      next = addMonthsClamped(focusedDate, -1);
    } else if (key === 'PageDown') {
      next = addMonthsClamped(focusedDate, 1);
    } else if (key === 'Home') {
      const start = firstDayOfWeek === 0 ? 0 : 1;
      const offset = (focusedDate.getDay() - start + 7) % 7;
      next = new Date(focusedDate.getFullYear(), focusedDate.getMonth(), focusedDate.getDate() - offset);
    } else if (key === 'End') {
      const start = firstDayOfWeek === 0 ? 0 : 1;
      const offset = (focusedDate.getDay() - start + 7) % 7;
      next = new Date(focusedDate.getFullYear(), focusedDate.getMonth(), focusedDate.getDate() + (6 - offset));
    } else if (key === 'Enter' || key === ' ') {
      e.preventDefault();
      selectDay(focusedDate);
      return;
    } else {
      return;
    }

    e.preventDefault();
    setFocusedDate(next);
    setViewYear(next.getFullYear());
    setViewMonth(next.getMonth());
    Promise.resolve().then(() => focusDayCell(next));
  }

  /** @param {string} rawText */
  function commitTypedText(rawText) {
    const trimmed = rawText.trim();
    if (!trimmed) {
      if (clearable) {
        commitDate(null, false);
      } else {
        setDraftText(null);
      }
      return;
    }
    const parsed = parseDateValue(trimmed, mode);
    if (parsed && (mode === 'time' || !isDayDisabled(parsed))) {
      commitDate(parsed, false);
    } else {
      setDraftText(null);
    }
  }

  // Build 42 calendar day cells
  const startDow = firstDayOfWeek === 0 ? 0 : 1;
  const firstOfMonth = new Date(viewYear, viewMonth, 1);
  const leadingOffset = (firstOfMonth.getDay() - startDow + 7) % 7;
  const today = new Date();
  const dayCells = Array.from({ length: 42 }, (_, i) => {
    const cellDate = new Date(viewYear, viewMonth, 1 - leadingOffset + i);
    return {
      date: cellDate,
      key: toDateKey(cellDate),
      isOther: cellDate.getMonth() !== viewMonth,
      isToday: compareDay(cellDate, today) === 0,
      isSelected: Boolean(selectedDate && compareDay(cellDate, selectedDate) === 0),
      isFocused: compareDay(cellDate, focusedDate) === 0,
      isDisabled: isDayDisabled(cellDate),
    };
  });
  const activeTabCellKey =
    dayCells.find((c) => c.isFocused && !c.isDisabled)?.key ??
    dayCells.find((c) => !c.isOther && !c.isDisabled)?.key ??
    dayCells.find((c) => !c.isDisabled)?.key ??
    dayCells[0]?.key ??
    '';

  const weekdays = getWeekdayLabels(startDow, locale);
  const decadeStart = Math.floor(viewYear / 12) * 12;
  const years = Array.from({ length: 12 }, (_, i) => decadeStart + i);

  const displayText = draftText !== null ? draftText : formatDisplay(selectedDate);
  const hasValue = Boolean(selectedDate) || (draftText !== null && draftText.length > 0);
  const currentHours = selectedDate ? selectedDate.getHours() : 0;
  const currentMinutes = selectedDate ? selectedDate.getMinutes() : 0;

  const effectiveStatus =
    status && status !== 'default'
      ? status
      : field?.invalid || field?.error
        ? 'danger'
        : field?.warningHint
          ? 'warning'
          : field?.successHint
            ? 'success'
            : 'default';

  const inputId = id ?? field?.forId;
  const resolvedPanelAriaLabel =
    panelAriaLabel || (mode === 'time' ? 'Choose time' : mode === 'datetime' ? 'Choose date and time' : 'Choose date');

  return h(
    'rc-datepicker',
    {
      ...rest,
      ref: hostRef,
      class: cx(
        'rc-datepicker',
        `rc-datepicker-${size}`,
        effectiveStatus !== 'default' && `rc-datepicker-${effectiveStatus}`,
        isOpen && 'rc-datepicker-open',
        isDisabled && 'rc-datepicker-disabled',
        cls,
        className,
      ),
    },
    h(
      'div',
      {
        ref: triggerRef,
        class: 'rc-datepicker-trigger',
        role: editable ? undefined : 'combobox',
        'aria-haspopup': editable ? undefined : 'dialog',
        'aria-expanded': editable ? undefined : (isOpen ? 'true' : 'false'),
        'aria-controls': !editable && isOpen ? panelId : undefined,
        'aria-disabled': !editable && isDisabled ? 'true' : undefined,
        'aria-labelledby': !editable ? field?.labelId : undefined,
        'aria-describedby': !editable ? field?.describedById : undefined,
        tabindex: !editable && !isDisabled ? 0 : undefined,
        onClick: () => {
          if (isDisabled) return;
          if (isOpen && !editable) {
            closePanel(false);
          } else if (!isOpen) {
            openPanel();
          }
        },
        onKeyDown: (/** @type {any} */ e) => {
          if (isDisabled) return;
          if (e.key === 'Escape' && isOpen) {
            e.preventDefault();
            closePanel(true);
            return;
          }
          if (e.key === 'ArrowDown' && !isOpen) {
            e.preventDefault();
            openPanel();
            return;
          }
          if (!editable && (e.key === 'Enter' || e.key === ' ')) {
            e.preventDefault();
            if (isOpen) closePanel(false);
            else openPanel();
          }
        },
      },
      h(
        'span',
        { class: 'rc-datepicker-icon', 'aria-hidden': 'true' },
        h(RcIcon, { name: mode === 'time' ? 'clock' : 'calendar', size: '16px' }),
      ),
      h(
        'span',
        { class: 'rc-datepicker-trigger-text' },
        editable
          ? h('input', {
              ref: inputRef,
              id: inputId,
              name,
              type: 'text',
              role: 'combobox',
              'aria-haspopup': 'dialog',
              'aria-expanded': isOpen ? 'true' : 'false',
              'aria-controls': isOpen ? panelId : undefined,
              class: 'rc-datepicker-trigger-input',
              value: displayText,
              placeholder: defaultPlaceholder,
              disabled: isDisabled,
              'aria-labelledby': !inputId ? field?.labelId : undefined,
              'aria-describedby': field?.describedById,
              'aria-invalid': effectiveStatus === 'danger' ? 'true' : undefined,
              onInput: (/** @type {any} */ e) => {
                setDraftText(String(e?.target?.value ?? ''));
              },
              onKeyDown: (/** @type {any} */ e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  e.stopPropagation();
                  commitTypedText(String(e?.target?.value ?? displayText));
                } else if (e.key === 'Escape' && isOpen) {
                  e.preventDefault();
                  e.stopPropagation();
                  closePanel(true);
                } else if (e.key === 'ArrowDown' && !isOpen) {
                  e.preventDefault();
                  e.stopPropagation();
                  openPanel();
                }
              },
              onBlur: () => {
                if (draftText !== null) {
                  commitTypedText(draftText);
                }
              },
            })
          : displayText || h('span', { style: { color: 'var(--datepicker-placeholder-color)' } }, defaultPlaceholder),
      ),
      clearable && hasValue && !isDisabled
        ? h(
            'button',
            {
              type: 'button',
              class: 'rc-datepicker-clear',
              'aria-label': clearAriaLabel,
              onMouseDown: (/** @type {any} */ e) => {
                if (e && typeof e.preventDefault === 'function') e.preventDefault();
              },
              onClick: (/** @type {any} */ e) => {
                if (e && typeof e.stopPropagation === 'function') e.stopPropagation();
                commitDate(null, false);
              },
            },
            h(RcIcon, { name: 'close', size: '14px' }),
          )
        : null,
    ),
    isOpen
      ? h(
          'div',
          {
            ref: panelRef,
            id: panelId,
            role: 'dialog',
            'aria-modal': 'false',
            'aria-label': resolvedPanelAriaLabel,
            class: cx(
              'rc-datepicker-panel',
              'rc-datepicker-overlay-panel',
              overlayStyle && 'rc-overlay-fixed',
            ),
            style: overlayStyle || undefined,
            onKeyDown: (/** @type {any} */ e) => {
              if (e.key === 'Escape') {
                e.preventDefault();
                e.stopPropagation();
                closePanel(true);
              }
            },
          },
          mode !== 'time'
            ? h(
                'div',
                { class: 'rc-datepicker-calendar' },
                h(
                  'div',
                  { class: 'rc-datepicker-cal-header' },
                  h(
                    RcButton,
                    {
                      variant: 'ghost',
                      status: 'secondary',
                      size: 'sm',
                      iconOnly: true,
                      'aria-label':
                        viewMode === 'days'
                          ? 'Previous month'
                          : viewMode === 'months'
                            ? 'Previous year'
                            : 'Previous 12 years',
                      onClick: () => {
                        if (viewMode === 'days') {
                          const prev = new Date(viewYear, viewMonth - 1, 1);
                          const lastDay = new Date(prev.getFullYear(), prev.getMonth() + 1, 0).getDate();
                          setViewYear(prev.getFullYear());
                          setViewMonth(prev.getMonth());
                          setFocusedDate(
                            new Date(prev.getFullYear(), prev.getMonth(), Math.min(focusedDate.getDate(), lastDay)),
                          );
                        } else if (viewMode === 'months') {
                          setViewYear((y) => y - 1);
                        } else {
                          setViewYear((y) => y - 12);
                        }
                      },
                    },
                    h(RcIcon, { name: 'chevron-left', size: '16px' }),
                  ),
                  h(
                    RcButton,
                    {
                      variant: 'ghost',
                      status: 'secondary',
                      size: 'sm',
                      class: 'rc-datepicker-month-label',
                      onClick: () => {
                        setViewMode((m) => (m === 'days' ? 'months' : m === 'months' ? 'years' : 'days'));
                      },
                    },
                    viewMode === 'days'
                      ? `${getMonthLabel(viewMonth, 'long', locale)} ${viewYear}`
                      : viewMode === 'months'
                        ? String(viewYear)
                        : `${decadeStart} \u2013 ${decadeStart + 11}`,
                  ),
                  h(
                    RcButton,
                    {
                      variant: 'ghost',
                      status: 'secondary',
                      size: 'sm',
                      iconOnly: true,
                      'aria-label':
                        viewMode === 'days'
                          ? 'Next month'
                          : viewMode === 'months'
                            ? 'Next year'
                            : 'Next 12 years',
                      onClick: () => {
                        if (viewMode === 'days') {
                          const next = new Date(viewYear, viewMonth + 1, 1);
                          const lastDay = new Date(next.getFullYear(), next.getMonth() + 1, 0).getDate();
                          setViewYear(next.getFullYear());
                          setViewMonth(next.getMonth());
                          setFocusedDate(
                            new Date(next.getFullYear(), next.getMonth(), Math.min(focusedDate.getDate(), lastDay)),
                          );
                        } else if (viewMode === 'months') {
                          setViewYear((y) => y + 1);
                        } else {
                          setViewYear((y) => y + 12);
                        }
                      },
                    },
                    h(RcIcon, { name: 'chevron-right', size: '16px' }),
                  ),
                ),
                viewMode === 'days'
                  ? [
                      h(
                        'div',
                        { class: 'rc-datepicker-weekdays', role: 'row' },
                        ...weekdays.map((wd, idx) =>
                          h('span', { key: `wd-${idx}`, class: 'rc-datepicker-weekday', role: 'columnheader' }, wd),
                        ),
                      ),
                      h(
                        'div',
                        {
                          class: 'rc-datepicker-days',
                          role: 'grid',
                          tabindex: -1,
                          'aria-label': `${getMonthLabel(viewMonth, 'long', locale)} ${viewYear}`,
                          onKeyDown: handleDayGridKeyDown,
                        },
                        ...dayCells.map((cell) =>
                          h(
                            'button',
                            {
                              key: cell.key,
                              type: 'button',
                              role: 'gridcell',
                              'data-date': cell.key,
                              disabled: cell.isDisabled,
                              tabindex: cell.key === activeTabCellKey ? 0 : -1,
                              'aria-selected': cell.isSelected ? 'true' : 'false',
                              'aria-disabled': cell.isDisabled ? 'true' : undefined,
                              'aria-current': cell.isToday ? 'date' : undefined,
                              class: cx(
                                'rc-datepicker-day',
                                cell.isOther && 'rc-datepicker-day-other',
                                cell.isToday && 'rc-datepicker-day-today',
                                cell.isSelected && 'rc-datepicker-day-selected',
                                cell.isDisabled && 'rc-datepicker-day-disabled',
                              ),
                              onClick: () => selectDay(cell.date),
                            },
                            String(cell.date.getDate()),
                          ),
                        ),
                      ),
                    ]
                  : viewMode === 'months'
                    ? h(
                        'div',
                        { class: 'rc-datepicker-month-grid', role: 'grid', 'aria-label': 'Select month' },
                        ...Array.from({ length: 12 }, (_, mIdx) => {
                          const isCurrentMonth =
                            selectedDate
                              ? selectedDate.getFullYear() === viewYear && selectedDate.getMonth() === mIdx
                              : viewMonth === mIdx;
                          return h(
                            'button',
                            {
                              key: `m-${mIdx}`,
                              type: 'button',
                              class: cx(
                                'rc-datepicker-month-cell',
                                isCurrentMonth && 'rc-datepicker-cell-active',
                              ),
                              onClick: () => {
                                setViewMonth(mIdx);
                                setFocusedDate(new Date(viewYear, mIdx, 1));
                                setViewMode('days');
                              },
                            },
                            getMonthLabel(mIdx, 'short', locale),
                          );
                        }),
                      )
                    : h(
                        'div',
                        { class: 'rc-datepicker-year-grid', role: 'grid', 'aria-label': 'Select year' },
                        ...years.map((yr) => {
                          const isCurrentYear = selectedDate ? selectedDate.getFullYear() === yr : viewYear === yr;
                          return h(
                            'button',
                            {
                              key: `y-${yr}`,
                              type: 'button',
                              class: cx(
                                'rc-datepicker-year-cell',
                                isCurrentYear && 'rc-datepicker-cell-active',
                              ),
                              onClick: () => {
                                setViewYear(yr);
                                setViewMode('months');
                              },
                            },
                            String(yr),
                          );
                        }),
                      ),
              )
            : null,
          mode === 'datetime' || mode === 'time'
            ? h(
                'div',
                {
                  class: cx(
                    'rc-datepicker-time-picker',
                    mode === 'time' && 'rc-datepicker-time-picker-standalone',
                  ),
                },
                h(
                  'div',
                  { class: 'rc-datepicker-spinner' },
                  h(
                    RcButton,
                    {
                      variant: 'ghost',
                      status: 'secondary',
                      size: 'sm',
                      iconOnly: true,
                      'aria-label': 'Increase hour',
                      onClick: () => updateTime('hour', currentHours + 1),
                    },
                    h(RcIcon, { name: 'chevron-up', size: '14px' }),
                  ),
                  h('input', {
                    type: 'text',
                    inputmode: 'numeric',
                    class: 'rc-datepicker-spinner-input',
                    'aria-label': 'Hour',
                    value: pad2(currentHours),
                    onKeyDown: (/** @type {any} */ e) => {
                      if (e.key === 'ArrowUp') {
                        e.preventDefault();
                        updateTime('hour', currentHours + 1);
                      } else if (e.key === 'ArrowDown') {
                        e.preventDefault();
                        updateTime('hour', currentHours - 1);
                      }
                    },
                    onChange: (/** @type {any} */ e) => {
                      const raw = String(e?.target?.value ?? '').trim();
                      if (/^\d{1,2}$/.test(raw)) {
                        const n = parseInt(raw, 10);
                        if (n >= 0 && n <= 23) {
                          updateTime('hour', n);
                          if (e?.target) e.target.value = pad2(n);
                          return;
                        }
                      }
                      if (e?.target) e.target.value = pad2(currentHours);
                    },
                  }),
                  h(
                    RcButton,
                    {
                      variant: 'ghost',
                      status: 'secondary',
                      size: 'sm',
                      iconOnly: true,
                      'aria-label': 'Decrease hour',
                      onClick: () => updateTime('hour', currentHours - 1),
                    },
                    h(RcIcon, { name: 'chevron-down', size: '14px' }),
                  ),
                ),
                h('span', { class: 'rc-datepicker-time-sep', 'aria-hidden': 'true' }, ':'),
                h(
                  'div',
                  { class: 'rc-datepicker-spinner' },
                  h(
                    RcButton,
                    {
                      variant: 'ghost',
                      status: 'secondary',
                      size: 'sm',
                      iconOnly: true,
                      'aria-label': 'Increase minute',
                      onClick: () => updateTime('minute', currentMinutes + stepMin),
                    },
                    h(RcIcon, { name: 'chevron-up', size: '14px' }),
                  ),
                  h('input', {
                    type: 'text',
                    inputmode: 'numeric',
                    class: 'rc-datepicker-spinner-input',
                    'aria-label': 'Minute',
                    value: pad2(currentMinutes),
                    onKeyDown: (/** @type {any} */ e) => {
                      if (e.key === 'ArrowUp') {
                        e.preventDefault();
                        updateTime('minute', currentMinutes + stepMin);
                      } else if (e.key === 'ArrowDown') {
                        e.preventDefault();
                        updateTime('minute', currentMinutes - stepMin);
                      }
                    },
                    onChange: (/** @type {any} */ e) => {
                      const raw = String(e?.target?.value ?? '').trim();
                      if (/^\d{1,2}$/.test(raw)) {
                        const n = parseInt(raw, 10);
                        if (n >= 0 && n <= 59) {
                          updateTime('minute', n);
                          if (e?.target) e.target.value = pad2(n);
                          return;
                        }
                      }
                      if (e?.target) e.target.value = pad2(currentMinutes);
                    },
                  }),
                  h(
                    RcButton,
                    {
                      variant: 'ghost',
                      status: 'secondary',
                      size: 'sm',
                      iconOnly: true,
                      'aria-label': 'Decrease minute',
                      onClick: () => updateTime('minute', currentMinutes - stepMin),
                    },
                    h(RcIcon, { name: 'chevron-down', size: '14px' }),
                  ),
                ),
              )
            : null,
          resolvedShowFooter
            ? h(
                'div',
                { class: 'rc-datepicker-footer' },
                showToday && mode !== 'time'
                  ? h(
                      RcButton,
                      {
                        variant: 'ghost',
                        status: 'primary',
                        size: 'sm',
                        disabled: isDayDisabled(today),
                        onClick: () => {
                          const t = new Date();
                          commitDate(t, mode === 'date');
                        },
                      },
                      'Today',
                    )
                  : null,
                clearable
                  ? h(
                      RcButton,
                      {
                        variant: 'ghost',
                        status: 'secondary',
                        size: 'sm',
                        onClick: () => commitDate(null, true),
                      },
                      'Clear',
                    )
                  : null,
                mode !== 'date'
                  ? h(
                      RcButton,
                      {
                        variant: 'ghost',
                        status: 'primary',
                        size: 'sm',
                        onClick: () => closePanel(true),
                      },
                      'Done',
                    )
                  : null,
              )
            : null,
        )
      : null,
  );
}
