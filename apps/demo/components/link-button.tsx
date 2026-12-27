import { Link } from '@nulweld/router';
import type { NcSize, NcStatus } from '@nulweld/components';

export interface LinkButtonProps {
  readonly to: string;
  readonly variant?: 'filled' | 'outline' | 'ghost';
  readonly status?: NcStatus;
  readonly size?: NcSize;
  readonly class?: string;
  readonly exact?: boolean;
  readonly replace?: boolean;
  readonly children?: any;
}

/**
 * Single interactive `<a>` SPA route link styled 1:1 by `a[ncButton]` in `@nulweld/styles`.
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
    'nc-button',
    `nc-button-${variant}`,
    `nc-button-${status}`,
    `nc-button-${size}`,
    extraClass || '',
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <Link to={to} exact={exact} replace={replace} ncButton="" class={cls}>
      {children}
    </Link>
  );
}
