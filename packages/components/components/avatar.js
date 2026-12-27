// @ts-check
/**
 * @nulweld/components — `NcAvatar` & `NcAvatarGroup` (`<nc-avatar>`, `<nc-avatar-group>`).
 * Displays user/entity photos with automatic initials fallback on load error, presence indicator,
 * semantic accents, and stacked overflow groups.
 */

import { h, Component, signal } from '../../core/index.js';
import { cx, unwrap, toRenderableChildren } from './shared.js';
import { NcIcon } from './icon.js';

const SIZES = new Set(['xs', 'sm', 'md', 'lg', 'xl']);
const SHAPES = new Set(['circle', 'rounded', 'square']);
const STATUSES = new Set(['default', 'primary', 'success', 'warning', 'danger', 'info']);
const PRESENCES = new Set(['online', 'away', 'busy', 'offline']);
const SAFE_DATA_IMAGE_RE = /^data:image\/(?:png|jpeg|jpg|gif|webp|avif);base64,[a-z0-9+/=\s]+$/i;
const UNSAFE_SCHEME_RE = /^(?:javascript|vbscript|data):/i;

/**
 * Reject unsafe URL schemes (`javascript:`, `vbscript:`, non-raster `data:`) so invalid URLs
 * fall back cleanly to initials/icon instead of rendering a broken `<img>`.
 * @param {any} raw
 * @returns {string | null}
 */
function sanitizeAvatarSrc(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const normalized = trimmed.replace(/[\u0000-\u0020\u007F]+/g, '');
  if (UNSAFE_SCHEME_RE.test(normalized)) {
    return SAFE_DATA_IMAGE_RE.test(trimmed) ? trimmed : null;
  }
  return trimmed;
}

/**
 * Derive crisp 1-2 character uppercase initials from a display name.
 * @param {string} name
 * @returns {string}
 */
export function extractInitials(name) {
  const cleaned = String(name || '').trim();
  if (!cleaned) return '';
  const parts = cleaned.split(/\s+/).filter(Boolean);
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
}

/**
 * `<nc-avatar>` — User or entity avatar with automatic initials fallback and presence dot.
 *
 * @param {{
 *   name?: string | { value: string, peek: () => string },
 *   src?: string | { value: string, peek: () => string },
 *   alt?: string,
 *   initials?: string,
 *   icon?: string,
 *   size?: 'xs' | 'sm' | 'md' | 'lg' | 'xl',
 *   shape?: 'circle' | 'rounded' | 'square',
 *   status?: 'default' | 'primary' | 'success' | 'warning' | 'danger' | 'info',
 *   presence?: 'online' | 'away' | 'busy' | 'offline',
 *   onClick?: (ev: any) => void,
 *   class?: string,
 *   className?: string,
 *   [key: string]: any
 * }} [props]
 */
export class NcAvatar extends Component {
  failedSrc = signal(/** @type {string | null} */ (null));

  render() {
    const {
      name = '',
      src,
      alt,
      initials,
      icon,
      size = 'md',
      shape = 'circle',
      status = 'default',
      presence,
      onClick,
      class: cls,
      className,
      ...rest
    } = this.props || {};

    const resolvedName = String(unwrap(name) || '');
    const safeSrc = sanitizeAvatarSrc(unwrap(src));
    const resolvedSize = SIZES.has(String(unwrap(size))) ? String(unwrap(size)) : 'md';
    const resolvedShape = SHAPES.has(String(unwrap(shape))) ? String(unwrap(shape)) : 'circle';
    const resolvedStatus = STATUSES.has(String(unwrap(status))) ? String(unwrap(status)) : 'default';
    const resolvedPresence = presence && PRESENCES.has(String(unwrap(presence))) ? String(unwrap(presence)) : null;

    const showImage = Boolean(safeSrc && this.failedSrc.value !== safeSrc);
    const derivedInitials = initials ? String(initials).slice(0, 2).toUpperCase() : extractInitials(resolvedName);
    const label = alt || resolvedName || derivedInitials || 'Avatar';
    const clickable = typeof onClick === 'function';

    const innerContent = showImage
      ? h('img', {
          class: 'nc-avatar-img',
          src: safeSrc,
          alt: label,
          onError: () => {
            this.failedSrc.value = safeSrc;
          },
        })
      : icon
        ? h(NcIcon, { name: icon, size: resolvedSize === 'xs' ? '12px' : resolvedSize === 'sm' ? '14px' : '18px' })
        : derivedInitials
          ? h('span', { 'aria-hidden': 'true' }, derivedInitials)
          : h(NcIcon, { name: 'person', size: resolvedSize === 'xs' ? '12px' : '16px' });

    return h(
      'nc-avatar',
      {
        ...rest,
        role: clickable ? 'button' : 'img',
        tabindex: clickable ? 0 : rest.tabindex,
        'aria-label': resolvedPresence ? `${label} (${resolvedPresence})` : label,
        class: cx(
          'nc-avatar',
          `nc-avatar-${resolvedSize}`,
          `nc-avatar-${resolvedShape}`,
          resolvedStatus !== 'default' && `nc-avatar-${resolvedStatus}`,
          clickable && 'nc-avatar-clickable',
          cls,
          className,
        ),
        onClick: clickable ? onClick : undefined,
        onKeyDown: clickable
          ? (/** @type {any} */ ev) => {
              if (ev.key === 'Enter' || ev.key === ' ') {
                if (typeof ev.preventDefault === 'function') ev.preventDefault();
                onClick(ev);
              }
            }
          : undefined,
      },
      innerContent,
      resolvedPresence
        ? h('span', {
            class: cx('nc-avatar-presence', `nc-avatar-presence-${resolvedPresence}`),
            'aria-hidden': 'true',
          })
        : null,
    );
  }
}

/**
 * `<nc-avatar-group>` — Stacked overlapping avatar list with automatic `+N` overflow badge.
 *
 * @param {{
 *   items?: Array<Record<string, any>> | { value: any[], peek: () => any[] },
 *   max?: number,
 *   size?: 'xs' | 'sm' | 'md' | 'lg' | 'xl',
 *   shape?: 'circle' | 'rounded' | 'square',
 *   ariaLabel?: string,
 *   children?: any,
 *   class?: string,
 *   className?: string,
 *   [key: string]: any
 * }} [props]
 */
export function NcAvatarGroup(props = {}) {
  const {
    items,
    max = 4,
    size = 'md',
    shape = 'circle',
    ariaLabel = 'Avatar group',
    children,
    class: cls,
    className,
    ...rest
  } = props;

  const resolvedSize = SIZES.has(String(unwrap(size))) ? String(unwrap(size)) : 'md';
  const resolvedShape = SHAPES.has(String(unwrap(shape))) ? String(unwrap(shape)) : 'circle';
  const limit = typeof max === 'number' && Number.isFinite(max) && max >= 1 ? Math.floor(max) : 4;

  const rawItems = unwrap(items);
  let visibleNodes = [];
  let overflowCount = 0;

  if (Array.isArray(rawItems)) {
    const validItems = rawItems.filter((item) => item && typeof item === 'object');
    const shown = validItems.slice(0, limit);
    overflowCount = Math.max(0, validItems.length - shown.length);
    visibleNodes = shown.map((item, idx) =>
      h(NcAvatar, {
        key: item.id ?? item.name ?? idx,
        size: resolvedSize,
        shape: resolvedShape,
        ...item,
      }),
    );
  } else {
    const childList = toRenderableChildren(children);
    visibleNodes = childList.slice(0, limit);
    overflowCount = Math.max(0, childList.length - visibleNodes.length);
  }

  return h(
    'nc-avatar-group',
    {
      ...rest,
      role: 'group',
      'aria-label': ariaLabel,
      class: cx('nc-avatar-group', cls, className),
    },
    ...visibleNodes,
    overflowCount > 0
      ? h(
          'span',
          {
            class: cx('nc-avatar', `nc-avatar-${resolvedSize}`, `nc-avatar-${resolvedShape}`, 'nc-avatar-overflow'),
            'aria-label': `${overflowCount} more`,
          },
          `+${overflowCount}`,
        )
      : null,
  );
}
