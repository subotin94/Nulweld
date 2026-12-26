import { Link } from '@nulweld/router';
import type { RcSize, RcStatus } from '@nulweld/ui';

export interface LinkButtonProps {
  readonly to: string;
  readonly variant?: 'filled' | 'outline' | 'ghost';
  readonly status?: RcStatus;
  readonly size?: RcSize;
  readonly class?: string;
  readonly exact?: boolean;
  readonly replace?: boolean;
  readonly children?: any;
}

/**
 * Single interactive `<a>` SPA route link styled 1:1 by `a[rcButton]` in `@nulweld/styles`.
 * Avoids invalid HTML5 nested `<a href><button>` elements and double Tab stops.
 */
export function LinkButton({
  to,
  variant = 'filled',
  status = 'primary',
  size = 'md',
  class: extraClass,
  exact,
  replace,
  children,
}: LinkButtonProps) {
  const cls = [
    'rc-button',
    `rc-button-${variant}`,
    `rc-button-${status}`,
    `rc-button-${size}`,
    extraClass || '',
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <Link to={to} exact={exact} replace={replace} rcButton="" class={cls}>
      {children}
    </Link>
  );
}
