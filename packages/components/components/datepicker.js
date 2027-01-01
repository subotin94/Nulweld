// @ts-check
/**
 * @nulweld/components — NcDatepicker (`<nc-datepicker>`).
 * Nulweld Components date / datetime / time picker with days/months/years views,
 * keyboard grid navigation, min/max/disabledDate constraints, FieldContext, and fixed overlay.
 * Zero external dependencies; browser-safe.
 */

import { h, Component, signal, computed, effect, batch, getContext } from '../../core/index.js';
import {
  cx,
  unwrap,
  isSignalLike,
  createUiId,
  computeFixedOverlayStyle,
  collectElements,
  FieldContext,
} from './shared.js';
import { NcIcon } from './icon.js';
import { NcButton } from './button.js';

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

  // Date mode with a zoned ISO timestamp (`2026-03-05T00:00:00.000Z`, the usual JSON form of a
  // date-only value): keep the calendar date as written. Converting the instant to local time
  // showed the previous day for every user west of UTC.
  if (mode === 'date') {
    const zoned = /^(\d{4})-(\d{2})-(\d{2})T[\d:.]+(?:Z|[+-]\d{2}:?\d{2})$/i.exec(trimmed);
    if (zoned) {
      const y = Number(zoned[1]);
      const mo = Number(zoned[2]);
      const da = Number(zoned[3]);
      const candidate = new Date(y, mo - 1, da, 0, 0, 0, 0);
      if (candidate.getFullYear() === y && candidate.getMonth() === mo - 1 && candidate.getDate() === da) {
        return candidate;
      }
      return null;
    }
  }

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

/**
 * Total minutes since midnight (`hours * 60 + minutes`).
 * @param {Date} d
 * @returns {number}
 */
function toMinutesOfDay(d) {
  return d.getHours() * 60 + d.getMinutes();
}

/**
 * Compare two Dates to minute precision (-1, 0, 1).
 * @param {Date} a
 * @param {Date} b
 * @returns {number}
 */
function compareDateTime(a, b) {
  const dayCmp = compareDay(a, b);
  if (dayCmp !== 0) return dayCmp;
  const am = toMinutesOfDay(a);
  const bm = toMinutesOfDay(b);
  if (am !== bm) return am < bm ? -1 : 1;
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
 * Nulweld `<nc-datepicker>` supporting `date`, `datetime`, and `time` modes.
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
export class NcDatepicker extends Component {
  /** @type {{ current: any }} */
  hostRef = { current: null };
  /** @type {{ current: any }} */
  triggerRef = { current: null };
  /** @type {{ current: any }} */
  inputRef = { current: null };
  /** @type {{ current: any }} */
  panelRef = { current: null };
  uid = createUiId('nc-dp');

  internalDate = signal(/** @type {Date | null} */ (null));
  open = signal(false);
  viewMode = signal(/** @type {'days' | 'months' | 'years'} */ ('days'));
  viewYear = signal(new Date().getFullYear());
  viewMonth = signal(new Date().getMonth());
  focusedDate = signal(new Date());
  draftText = signal(/** @type {string | null} */ (null));
  overlayStyle = signal(/** @type {Record<string, string | number> | null} */ (null));
  isDisabledSignal = computed(() => Boolean(unwrap((this.props || {}).disabled ?? false)));
  isOpenSignal = computed(() => this.open.value && !this.isDisabledSignal.value);

  onInit() {
    const props = this.props || {};
    const mode = props.mode ?? 'date';
    const initialDate = parseDateValue(
      props.value !== undefined ? unwrap(props.value) : (props.defaultValue ?? null),
      mode,
    );
    const baseDate = initialDate || new Date();
    this.internalDate.value = initialDate;
    this.viewYear.value = baseDate.getFullYear();
    this.viewMonth.value = baseDate.getMonth();
    this.focusedDate.value = new Date(baseDate.getFullYear(), baseDate.getMonth(), baseDate.getDate());
  }

  /** @param {Record<string, { previousValue: unknown, currentValue: unknown }>} changes */
  onChanges(changes) {
    if (
      changes?.value &&
      changes.value.currentValue !== undefined &&
      !isSignalLike(changes.value.currentValue)
    ) {
      const prev = changes.value.previousValue;
      const next = changes.value.currentValue;
      if (prev instanceof Date && next instanceof Date && prev.getTime() === next.getTime()) {
        return;
      }
      const props = this.props || {};
      const mode = props.mode ?? 'date';
      const parsed = parseDateValue(next, mode);
      batch(() => {
        this.internalDate.value = parsed;
        this.draftText.value = null;
        if (parsed) {
          this.viewYear.value = parsed.getFullYear();
          this.viewMonth.value = parsed.getMonth();
          this.focusedDate.value = new Date(parsed.getFullYear(), parsed.getMonth(), parsed.getDate());
        }
      });
    }
  }

  afterViewInit() {
    const disposeDisabled = effect(() => {
      if (this.isDisabledSignal.value && this.open.value) {
        this.open.value = false;
      }
    });

    const disposePos = effect(() => {
      if (!this.isOpenSignal.value) {
        this.overlayStyle.value = null;
        return;
      }
      const updatePos = () => {
        this.overlayStyle.value = computeFixedOverlayStyle(this.triggerRef.current || this.hostRef.current, {
          minSpace: 280,
          minWidth: 256,
        });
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
    });

    const disposeOutside = effect(() => {
      if (!this.isOpenSignal.value || typeof document === 'undefined' || typeof document.addEventListener !== 'function') {
        return;
      }
      /** @param {any} e */
      const onDocMouseDown = (e) => {
        const host = this.hostRef.current;
        if (host && typeof host.contains === 'function' && !host.contains(e.target)) {
          this.open.value = false;
        }
      };
      document.addEventListener('mousedown', onDocMouseDown);
      return () => {
        if (typeof document.removeEventListener === 'function') {
          document.removeEventListener('mousedown', onDocMouseDown);
        }
      };
    });

    return () => {
      disposeOutside();
      disposePos();
      disposeDisabled();
    };
  }

  render() {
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
    } = this.props || {};

    const field = getContext(FieldContext);
    const panelId = `${this.uid}-panel`;

    const isDisabled = Boolean(unwrap(disabled));
    const isSignalValue = isSignalLike(value);
    const isControlled = value !== undefined && (isSignalValue || typeof onChange === 'function');
    const rawMin = unwrap(min);
    const rawMax = unwrap(max);
    const minDate = parseDateValue(rawMin, mode);
    let maxDate = parseDateValue(rawMax, mode);
    if (
      mode === 'datetime' &&
      maxDate &&
      typeof rawMax === 'string' &&
      /^\d{4}-\d{1,2}-\d{1,2}$/.test(rawMax.trim())
    ) {
      maxDate = new Date(maxDate.getFullYear(), maxDate.getMonth(), maxDate.getDate(), 23, 59, 0, 0);
    }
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

    const internalDate = this.internalDate.value;
    const open = this.open.value;
    const viewMode = this.viewMode.value;
    const viewYear = this.viewYear.value;
    const viewMonth = this.viewMonth.value;
    const focusedDate = this.focusedDate.value;
    const draftText = this.draftText.value;
    const overlayStyle = this.overlayStyle.value;

    const selectedDate = isControlled ? parseDateValue(unwrap(value), mode) : internalDate;
    const isOpen = open && !isDisabled;

    /** @param {Date | null} d */
    const formatDisplay = (d) => {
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
    };

    /** @param {Date} d */
    const isDayDisabled = (d) => {
      if (minDate && compareDay(d, minDate) < 0) return true;
      if (maxDate && compareDay(d, maxDate) > 0) return true;
      if (typeof disabledDate === 'function' && Boolean(disabledDate(d))) return true;
      return false;
    };

    /**
     * Full value-level min/max/disabledDate check respecting `mode`
     * (`date` by day, `time` by hours*60+minutes, `datetime` by full day+time).
     * @param {Date} d
     */
    const isValueDisabled = (d) => {
      if (mode === 'time') {
        const mins = toMinutesOfDay(d);
        if (minDate && mins < toMinutesOfDay(minDate)) return true;
        if (maxDate && mins > toMinutesOfDay(maxDate)) return true;
        if (typeof disabledDate === 'function' && Boolean(disabledDate(d))) return true;
        return false;
      }
      if (mode === 'datetime') {
        if (minDate && compareDateTime(d, minDate) < 0) return true;
        if (maxDate && compareDateTime(d, maxDate) > 0) return true;
        if (typeof disabledDate === 'function' && Boolean(disabledDate(d))) return true;
        return false;
      }
      return isDayDisabled(d);
    };

    const focusTrigger = () => {
      const target = editable && this.inputRef.current ? this.inputRef.current : this.triggerRef.current;
      if (target && typeof target.focus === 'function') {
        target.focus();
      }
    };

    /** @param {Date} target */
    const focusDayCell = (target) => {
      const panel = this.panelRef.current;
      if (!panel) return;
      const key = toDateKey(target);
      const cell = collectElements(panel, (el) => el.getAttribute('data-date') === key)[0];
      if (cell && !cell.disabled && typeof cell.focus === 'function') {
        cell.focus();
        return;
      }
      const grid = collectElements(panel, (el) => String(el.className || '').includes('nc-datepicker-days'))[0];
      if (grid && typeof grid.focus === 'function') {
        grid.focus();
      }
    };

    /**
     * Commit a new date or null.
     * @param {Date | null} nextDate
     * @param {boolean} [shouldClose=false]
     * @returns {boolean}
     */
    const commitDate = (nextDate, shouldClose = false) => {
      if (nextDate && isValueDisabled(nextDate)) return false;
      batch(() => {
        this.draftText.value = null;
        if (!isControlled) {
          this.internalDate.value = nextDate;
        }
        if (nextDate) {
          this.viewYear.value = nextDate.getFullYear();
          this.viewMonth.value = nextDate.getMonth();
          this.focusedDate.value = new Date(nextDate.getFullYear(), nextDate.getMonth(), nextDate.getDate());
        }
        if (shouldClose) {
          this.open.value = false;
        }
      });
      if (typeof onChange === 'function') {
        onChange(nextDate ? formatIsoValue(nextDate, mode) : null, nextDate ? new Date(nextDate.getTime()) : null);
      }
      if (shouldClose) {
        focusTrigger();
      }
      return true;
    };

    const openPanel = () => {
      if (isDisabled) return;
      const anchor = selectedDate || new Date();
      batch(() => {
        this.viewYear.value = anchor.getFullYear();
        this.viewMonth.value = anchor.getMonth();
        this.focusedDate.value = new Date(anchor.getFullYear(), anchor.getMonth(), anchor.getDate());
        this.viewMode.value = 'days';
        this.open.value = true;
      });
    };

    /** @param {boolean} [restoreFocus=false] */
    const closePanel = (restoreFocus = false) => {
      this.open.value = false;
      if (restoreFocus) focusTrigger();
    };

    /** @param {Date} dayDate */
    const selectDay = (dayDate) => {
      if (isDayDisabled(dayDate)) return;
      const hours = selectedDate ? selectedDate.getHours() : 0;
      const mins = selectedDate ? selectedDate.getMinutes() : 0;
      const next = new Date(dayDate.getFullYear(), dayDate.getMonth(), dayDate.getDate(), hours, mins, 0, 0);
      if (mode === 'datetime') {
        if (minDate && compareDay(next, minDate) === 0 && toMinutesOfDay(next) < toMinutesOfDay(minDate)) {
          next.setHours(minDate.getHours(), minDate.getMinutes(), 0, 0);
        }
        if (maxDate && compareDay(next, maxDate) === 0 && toMinutesOfDay(next) > toMinutesOfDay(maxDate)) {
          next.setHours(maxDate.getHours(), maxDate.getMinutes(), 0, 0);
        }
      }
      commitDate(next, mode === 'date');
    };

    /**
     * Update hour or minute on current or fallback date.
     * @param {'hour' | 'minute'} unit
     * @param {number} nextVal
     * @param {-1 | 0 | 1} [stepDir=0]
     * @returns {boolean}
     */
    const updateTime = (unit, nextVal, stepDir = 0) => {
      let base;
      if (selectedDate) {
        base = new Date(selectedDate.getTime());
      } else {
        const today = new Date();
        const seed =
          mode === 'time'
            ? (minDate || maxDate || today)
            : minDate && compareDay(today, minDate) < 0
              ? minDate
              : maxDate && compareDay(today, maxDate) > 0
                ? (minDate || maxDate)
                : today;
        base = new Date(seed.getFullYear(), seed.getMonth(), seed.getDate(), 0, 0, 0, 0);
      }

      const dayMinMins =
        minDate && (mode === 'time' || compareDay(base, minDate) === 0) ? toMinutesOfDay(minDate) : 0;
      const dayMaxMins =
        maxDate && (mode === 'time' || compareDay(base, maxDate) === 0) ? toMinutesOfDay(maxDate) : 23 * 60 + 59;

      if (unit === 'hour') {
        const hVal = ((nextVal % 24) + 24) % 24;
        base.setHours(hVal);
        if (dayMinMins <= dayMaxMins) {
          const minM = Math.max(0, dayMinMins - hVal * 60);
          const maxM = Math.min(59, dayMaxMins - hVal * 60);
          if (minM <= maxM) {
            const curM = base.getMinutes();
            if (curM < minM) base.setMinutes(minM);
            else if (curM > maxM) base.setMinutes(maxM);
          } else if (!selectedDate && stepDir !== 0) {
            const targetMins = stepDir > 0 ? dayMinMins : dayMaxMins;
            base.setHours(Math.floor(targetMins / 60), targetMins % 60);
          }
        }
      } else {
        const mVal = ((nextVal % 60) + 60) % 60;
        if (!selectedDate && dayMinMins <= dayMaxMins) {
          const initialMins = base.getHours() * 60 + mVal;
          if (initialMins < dayMinMins || initialMins > dayMaxMins) {
            if (stepDir !== 0) {
              const targetMins = stepDir > 0 ? dayMinMins : dayMaxMins;
              base.setHours(Math.floor(targetMins / 60), targetMins % 60);
            } else {
              const minH = Math.max(0, Math.ceil((dayMinMins - mVal) / 60));
              const maxH = Math.min(23, Math.floor((dayMaxMins - mVal) / 60));
              if (minH <= maxH) {
                base.setHours(minH, mVal);
              } else {
                base.setMinutes(mVal);
              }
            }
          } else {
            base.setMinutes(mVal);
          }
        } else {
          base.setMinutes(mVal);
        }
      }
      base.setSeconds(0, 0);
      if (isValueDisabled(base)) return false;
      return commitDate(base, false);
    };

    /** @param {any} e */
    const handleDayGridKeyDown = (e) => {
      if (e.ctrlKey || e.metaKey || e.altKey) return;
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
        next = addMonthsClamped(focusedDate, e.shiftKey ? -12 : -1);
      } else if (key === 'PageDown') {
        next = addMonthsClamped(focusedDate, e.shiftKey ? 12 : 1);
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
      batch(() => {
        this.focusedDate.value = next;
        this.viewYear.value = next.getFullYear();
        this.viewMonth.value = next.getMonth();
      });
      Promise.resolve().then(() => focusDayCell(next));
    };

    /** @param {string} rawText */
    const commitTypedText = (rawText) => {
      const trimmed = rawText.trim();
      if (!trimmed) {
        if (clearable) {
          commitDate(null, false);
        } else {
          this.draftText.value = null;
        }
        return;
      }
      const parsed = parseDateValue(trimmed, mode);
      if (parsed && !isValueDisabled(parsed)) {
        commitDate(parsed, false);
      } else {
        this.draftText.value = null;
      }
    };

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

    /** @type {Record<string, any>} */
    const hostRest = {};
    /** @type {Record<string, any>} */
    const controlAriaRest = {};
    let requiredProp;
    for (const [k, v] of Object.entries(rest)) {
      if (k === 'required') {
        requiredProp = v;
      } else if (k.startsWith('aria-')) {
        controlAriaRest[k] = v;
      } else {
        hostRest[k] = v;
      }
    }
    const isRequired =
      requiredProp !== undefined ? Boolean(unwrap(requiredProp)) : Boolean(field?.required);

    return h(
      'nc-datepicker',
      {
        ...hostRest,
        ref: this.hostRef,
        class: cx(
          'nc-datepicker',
          `nc-datepicker-${size}`,
          effectiveStatus !== 'default' && `nc-datepicker-${effectiveStatus}`,
          isOpen && 'nc-datepicker-open',
          isDisabled && 'nc-datepicker-disabled',
          cls,
          className,
        ),
      },
      h(
        'div',
        {
          ...(!editable ? controlAriaRest : {}),
          ref: this.triggerRef,
          id: !editable ? inputId : undefined,
          class: 'nc-datepicker-trigger',
          role: editable ? undefined : 'combobox',
          'aria-haspopup': editable ? undefined : 'dialog',
          'aria-expanded': editable ? undefined : (isOpen ? 'true' : 'false'),
          'aria-controls': !editable && isOpen ? panelId : undefined,
          'aria-disabled': !editable && isDisabled ? 'true' : undefined,
          'aria-required': !editable
            ? (controlAriaRest['aria-required'] ?? (isRequired ? 'true' : undefined))
            : undefined,
          'aria-invalid': !editable
            ? (controlAriaRest['aria-invalid'] ?? (effectiveStatus === 'danger' ? 'true' : undefined))
            : undefined,
          'aria-labelledby': !editable
            ? (controlAriaRest['aria-labelledby'] ?? (!controlAriaRest['aria-label'] ? field?.labelId : undefined))
            : undefined,
          'aria-describedby': !editable
            ? (controlAriaRest['aria-describedby'] ?? field?.describedById)
            : undefined,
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
              if (typeof e.stopPropagation === 'function') e.stopPropagation();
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
          { class: 'nc-datepicker-icon', 'aria-hidden': 'true' },
          h(NcIcon, { name: mode === 'time' ? 'clock' : 'calendar', size: '16px' }),
        ),
        h(
          'span',
          { class: 'nc-datepicker-trigger-text' },
          editable
            ? h('input', {
                ...controlAriaRest,
                ref: this.inputRef,
                id: inputId,
                name,
                type: 'text',
                role: 'combobox',
                'aria-haspopup': 'dialog',
                'aria-expanded': isOpen ? 'true' : 'false',
                'aria-controls': isOpen ? panelId : undefined,
                class: 'nc-datepicker-trigger-input',
                value: displayText,
                placeholder: defaultPlaceholder,
                disabled: isDisabled,
                required: isRequired || undefined,
                'aria-labelledby':
                  controlAriaRest['aria-labelledby'] ??
                  (!controlAriaRest['aria-label'] && !inputId ? field?.labelId : undefined),
                'aria-describedby': controlAriaRest['aria-describedby'] ?? field?.describedById,
                'aria-invalid':
                  controlAriaRest['aria-invalid'] ?? (effectiveStatus === 'danger' ? 'true' : undefined),
                onInput: (/** @type {any} */ e) => {
                  this.draftText.value = String(e?.target?.value ?? '');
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
                  if (this.draftText.peek() !== null) {
                    commitTypedText(/** @type {string} */ (this.draftText.peek()));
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
                class: 'nc-datepicker-clear',
                'aria-label': clearAriaLabel,
                onMouseDown: (/** @type {any} */ e) => {
                  if (e && typeof e.preventDefault === 'function') e.preventDefault();
                },
                onClick: (/** @type {any} */ e) => {
                  if (e && typeof e.stopPropagation === 'function') e.stopPropagation();
                  commitDate(null, false);
                },
              },
              h(NcIcon, { name: 'close', size: '14px' }),
            )
          : null,
      ),
      isOpen
        ? h(
            'div',
            {
              ref: this.panelRef,
              id: panelId,
              role: 'dialog',
              'aria-modal': 'false',
              'aria-label': resolvedPanelAriaLabel,
              class: cx(
                'nc-datepicker-panel',
                'nc-datepicker-overlay-panel',
                overlayStyle && 'nc-overlay-fixed',
              ),
              style: overlayStyle || undefined,
              onMouseDown: (/** @type {any} */ e) => {
                if (
                  String(e?.target?.tagName || '').toUpperCase() !== 'INPUT' &&
                  typeof e?.preventDefault === 'function'
                ) {
                  e.preventDefault();
                }
              },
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
                  { class: 'nc-datepicker-calendar' },
                  h(
                    'div',
                    { class: 'nc-datepicker-cal-header' },
                    h(
                      NcButton,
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
                            batch(() => {
                              this.viewYear.value = prev.getFullYear();
                              this.viewMonth.value = prev.getMonth();
                              this.focusedDate.value = new Date(
                                prev.getFullYear(),
                                prev.getMonth(),
                                Math.min(focusedDate.getDate(), lastDay),
                              );
                            });
                          } else if (viewMode === 'months') {
                            this.viewYear.value = this.viewYear.peek() - 1;
                          } else {
                            this.viewYear.value = this.viewYear.peek() - 12;
                          }
                        },
                      },
                      h(NcIcon, { name: 'chevron-left', size: '16px' }),
                    ),
                    h(
                      NcButton,
                      {
                        variant: 'ghost',
                        status: 'secondary',
                        size: 'sm',
                        class: 'nc-datepicker-month-label',
                        onClick: () => {
                          const m = this.viewMode.peek();
                          this.viewMode.value = m === 'days' ? 'months' : m === 'months' ? 'years' : 'days';
                        },
                      },
                      viewMode === 'days'
                        ? `${getMonthLabel(viewMonth, 'long', locale)} ${viewYear}`
                        : viewMode === 'months'
                          ? String(viewYear)
                          : `${decadeStart} \u2013 ${decadeStart + 11}`,
                    ),
                    h(
                      NcButton,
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
                            batch(() => {
                              this.viewYear.value = next.getFullYear();
                              this.viewMonth.value = next.getMonth();
                              this.focusedDate.value = new Date(
                                next.getFullYear(),
                                next.getMonth(),
                                Math.min(focusedDate.getDate(), lastDay),
                              );
                            });
                          } else if (viewMode === 'months') {
                            this.viewYear.value = this.viewYear.peek() + 1;
                          } else {
                            this.viewYear.value = this.viewYear.peek() + 12;
                          }
                        },
                      },
                      h(NcIcon, { name: 'chevron-right', size: '16px' }),
                    ),
                  ),
                  viewMode === 'days'
                    ? h(
                        'div',
                        {
                          class: 'nc-datepicker-days',
                          role: 'grid',
                          tabindex: -1,
                          'aria-label': `${getMonthLabel(viewMonth, 'long', locale)} ${viewYear}`,
                          onKeyDown: handleDayGridKeyDown,
                        },
                        h(
                          'div',
                          { class: 'nc-datepicker-weekdays', role: 'row', style: { display: 'contents' } },
                          ...weekdays.map((wd, idx) =>
                            h('span', { key: `wd-${idx}`, class: 'nc-datepicker-weekday', role: 'columnheader' }, wd),
                          ),
                        ),
                        ...Array.from({ length: 6 }, (_, weekIdx) =>
                          h(
                            'div',
                            { key: `week-${weekIdx}`, role: 'row', style: { display: 'contents' } },
                            ...dayCells.slice(weekIdx * 7, weekIdx * 7 + 7).map((cell) =>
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
                                    'nc-datepicker-day',
                                    cell.isOther && 'nc-datepicker-day-other',
                                    cell.isToday && 'nc-datepicker-day-today',
                                    cell.isSelected && 'nc-datepicker-day-selected',
                                    cell.isDisabled && 'nc-datepicker-day-disabled',
                                  ),
                                  onClick: () => selectDay(cell.date),
                                },
                                String(cell.date.getDate()),
                              ),
                            ),
                          ),
                        ),
                      )
                    : viewMode === 'months'
                      ? h(
                          'div',
                          { class: 'nc-datepicker-month-grid', role: 'grid', 'aria-label': 'Select month' },
                          ...Array.from({ length: 3 }, (_, rowIdx) =>
                            h(
                              'div',
                              { key: `m-row-${rowIdx}`, role: 'row', style: { display: 'contents' } },
                              ...Array.from({ length: 4 }, (_, colIdx) => {
                                const mIdx = rowIdx * 4 + colIdx;
                                const isCurrentMonth =
                                  selectedDate
                                    ? selectedDate.getFullYear() === viewYear && selectedDate.getMonth() === mIdx
                                    : viewMonth === mIdx;
                                return h(
                                  'button',
                                  {
                                    key: `m-${mIdx}`,
                                    type: 'button',
                                    role: 'gridcell',
                                    'data-month': String(mIdx),
                                    'aria-selected': isCurrentMonth ? 'true' : 'false',
                                    class: cx(
                                      'nc-datepicker-month-cell',
                                      isCurrentMonth && 'nc-datepicker-cell-active',
                                    ),
                                    onKeyDown: (/** @type {any} */ e) => {
                                      if (e.ctrlKey || e.metaKey || e.altKey) return;
                                      const k = e.key;
                                      let target = mIdx;
                                      if (k === 'ArrowRight') target = mIdx + 1;
                                      else if (k === 'ArrowLeft') target = mIdx - 1;
                                      else if (k === 'ArrowDown') target = mIdx + 4;
                                      else if (k === 'ArrowUp') target = mIdx - 4;
                                      else if (k === 'Home') target = 0;
                                      else if (k === 'End') target = 11;
                                      else return;
                                      e.preventDefault();
                                      let yearDelta = 0;
                                      while (target < 0) {
                                        target += 12;
                                        yearDelta -= 1;
                                      }
                                      while (target > 11) {
                                        target -= 12;
                                        yearDelta += 1;
                                      }
                                      if (yearDelta !== 0) {
                                        this.viewYear.value = this.viewYear.peek() + yearDelta;
                                      }
                                      const focusIdx = target;
                                      Promise.resolve().then(() => {
                                        const panel = this.panelRef.current;
                                        if (!panel) return;
                                        const cell = collectElements(
                                          panel,
                                          (el) => el.getAttribute('data-month') === String(focusIdx),
                                        )[0];
                                        if (cell && typeof cell.focus === 'function') cell.focus();
                                      });
                                    },
                                    onClick: () => {
                                      const nextFocus = new Date(viewYear, mIdx, 1);
                                      this.viewMonth.value = mIdx;
                                      this.focusedDate.value = nextFocus;
                                      this.viewMode.value = 'days';
                                      // The clicked cell is unmounted by the view switch: move focus
                                      // into the day grid instead of losing it to <body>.
                                      Promise.resolve().then(() => focusDayCell(nextFocus));
                                    },
                                  },
                                  getMonthLabel(mIdx, 'short', locale),
                                );
                              }),
                            ),
                          ),
                        )
                      : h(
                          'div',
                          { class: 'nc-datepicker-year-grid', role: 'grid', 'aria-label': 'Select year' },
                          ...Array.from({ length: 3 }, (_, rowIdx) =>
                            h(
                              'div',
                              { key: `y-row-${rowIdx}`, role: 'row', style: { display: 'contents' } },
                              ...years.slice(rowIdx * 4, rowIdx * 4 + 4).map((yr, colIdx) => {
                                const yIdx = rowIdx * 4 + colIdx;
                                const isCurrentYear = selectedDate ? selectedDate.getFullYear() === yr : viewYear === yr;
                                return h(
                                  'button',
                                  {
                                    key: `y-${yr}`,
                                    type: 'button',
                                    role: 'gridcell',
                                    'data-year': String(yr),
                                    'aria-selected': isCurrentYear ? 'true' : 'false',
                                    class: cx(
                                      'nc-datepicker-year-cell',
                                      isCurrentYear && 'nc-datepicker-cell-active',
                                    ),
                                    onKeyDown: (/** @type {any} */ e) => {
                                      if (e.ctrlKey || e.metaKey || e.altKey) return;
                                      const k = e.key;
                                      let targetIdx = yIdx;
                                      if (k === 'ArrowRight') targetIdx = yIdx + 1;
                                      else if (k === 'ArrowLeft') targetIdx = yIdx - 1;
                                      else if (k === 'ArrowDown') targetIdx = yIdx + 4;
                                      else if (k === 'ArrowUp') targetIdx = yIdx - 4;
                                      else if (k === 'Home') targetIdx = 0;
                                      else if (k === 'End') targetIdx = 11;
                                      else return;
                                      e.preventDefault();
                                      const targetYear = decadeStart + targetIdx;
                                      if (targetIdx < 0) {
                                        this.viewYear.value = this.viewYear.peek() - 12;
                                      } else if (targetIdx > 11) {
                                        this.viewYear.value = this.viewYear.peek() + 12;
                                      }
                                      Promise.resolve().then(() => {
                                        const panel = this.panelRef.current;
                                        if (!panel) return;
                                        const cell = collectElements(
                                          panel,
                                          (el) => el.getAttribute('data-year') === String(targetYear),
                                        )[0];
                                        if (cell && typeof cell.focus === 'function') cell.focus();
                                      });
                                    },
                                    onClick: () => {
                                      this.viewYear.value = yr;
                                      this.viewMode.value = 'months';
                                      Promise.resolve().then(() => {
                                        const panel = this.panelRef.current;
                                        if (!panel) return;
                                        const cells = collectElements(panel, (el) =>
                                          String(el.className || '').includes('nc-datepicker-month-cell'),
                                        );
                                        const target =
                                          cells.find((el) => String(el.className || '').includes('nc-datepicker-cell-active')) ||
                                          cells[0];
                                        if (target && typeof target.focus === 'function') target.focus();
                                      });
                                    },
                                  },
                                  String(yr),
                                );
                              }),
                            ),
                          ),
                        ),
                )
              : null,
            mode === 'datetime' || mode === 'time'
              ? h(
                  'div',
                  {
                    class: cx(
                      'nc-datepicker-time-picker',
                      mode === 'time' && 'nc-datepicker-time-picker-standalone',
                    ),
                  },
                  h(
                    'div',
                    { class: 'nc-datepicker-spinner' },
                    h(
                      NcButton,
                      {
                        variant: 'ghost',
                        status: 'secondary',
                        size: 'sm',
                        iconOnly: true,
                        'aria-label': 'Increase hour',
                        onClick: () => updateTime('hour', currentHours + 1, 1),
                      },
                      h(NcIcon, { name: 'chevron-up', size: '14px' }),
                    ),
                    h('input', {
                      type: 'text',
                      inputmode: 'numeric',
                      class: 'nc-datepicker-spinner-input',
                      'aria-label': 'Hour',
                      value: pad2(currentHours),
                      onKeyDown: (/** @type {any} */ e) => {
                        if (e.key === 'ArrowUp') {
                          e.preventDefault();
                          updateTime('hour', currentHours + 1, 1);
                        } else if (e.key === 'ArrowDown') {
                          e.preventDefault();
                          updateTime('hour', currentHours - 1, -1);
                        }
                      },
                      onChange: (/** @type {any} */ e) => {
                        const raw = String(e?.target?.value ?? '').trim();
                        if (/^\d{1,2}$/.test(raw)) {
                          const n = parseInt(raw, 10);
                          if (n >= 0 && n <= 23) {
                            const applied = updateTime('hour', n);
                            if (e?.target) e.target.value = pad2(applied ? n : currentHours);
                            return;
                          }
                        }
                        if (e?.target) e.target.value = pad2(currentHours);
                      },
                    }),
                    h(
                      NcButton,
                      {
                        variant: 'ghost',
                        status: 'secondary',
                        size: 'sm',
                        iconOnly: true,
                        'aria-label': 'Decrease hour',
                        onClick: () => updateTime('hour', currentHours - 1, -1),
                      },
                      h(NcIcon, { name: 'chevron-down', size: '14px' }),
                    ),
                  ),
                  h('span', { class: 'nc-datepicker-time-sep', 'aria-hidden': 'true' }, ':'),
                  h(
                    'div',
                    { class: 'nc-datepicker-spinner' },
                    h(
                      NcButton,
                      {
                        variant: 'ghost',
                        status: 'secondary',
                        size: 'sm',
                        iconOnly: true,
                        'aria-label': 'Increase minute',
                        onClick: () => updateTime('minute', currentMinutes + stepMin, 1),
                      },
                      h(NcIcon, { name: 'chevron-up', size: '14px' }),
                    ),
                    h('input', {
                      type: 'text',
                      inputmode: 'numeric',
                      class: 'nc-datepicker-spinner-input',
                      'aria-label': 'Minute',
                      value: pad2(currentMinutes),
                      onKeyDown: (/** @type {any} */ e) => {
                        if (e.key === 'ArrowUp') {
                          e.preventDefault();
                          updateTime('minute', currentMinutes + stepMin, 1);
                        } else if (e.key === 'ArrowDown') {
                          e.preventDefault();
                          updateTime('minute', currentMinutes - stepMin, -1);
                        }
                      },
                      onChange: (/** @type {any} */ e) => {
                        const raw = String(e?.target?.value ?? '').trim();
                        if (/^\d{1,2}$/.test(raw)) {
                          const n = parseInt(raw, 10);
                          if (n >= 0 && n <= 59) {
                            const applied = updateTime('minute', n);
                            if (e?.target) e.target.value = pad2(applied ? n : currentMinutes);
                            return;
                          }
                        }
                        if (e?.target) e.target.value = pad2(currentMinutes);
                      },
                    }),
                    h(
                      NcButton,
                      {
                        variant: 'ghost',
                        status: 'secondary',
                        size: 'sm',
                        iconOnly: true,
                        'aria-label': 'Decrease minute',
                        onClick: () => updateTime('minute', currentMinutes - stepMin, -1),
                      },
                      h(NcIcon, { name: 'chevron-down', size: '14px' }),
                    ),
                  ),
                )
              : null,
            resolvedShowFooter
              ? h(
                  'div',
                  { class: 'nc-datepicker-footer' },
                  showToday && mode !== 'time'
                    ? h(
                        NcButton,
                        {
                          variant: 'ghost',
                          status: 'primary',
                          size: 'sm',
                          disabled: isValueDisabled(today),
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
                        NcButton,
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
                        NcButton,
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
}
