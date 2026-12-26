export interface NulweldLogoProps {
  size?: number;
  class?: string;
  title?: string;
  variant?: 'badge' | 'mark';
}

/**
 * Official Nulweld brand icon: white geometric "N" centered on a `#5BA3E6` rounded tile
 * (matches `assets/logo-icon.svg`). Pass `variant="mark"` for the bare `#5BA3E6` mark.
 */
export function NulweldLogo({ size = 28, class: className, title, variant = 'badge' }: NulweldLogoProps) {
  if (variant === 'mark') {
    return (
      <svg
        width={size}
        height={size}
        viewBox="0 0 44 44"
        fill="none"
        xmlns="http://www.w3.org/2000/svg"
        class={className}
        role={title ? 'img' : undefined}
        aria-label={title}
        aria-hidden={title ? undefined : 'true'}
      >
        <path d="M2 8.8L12.2 24V43H2V8.8Z" fill="#5BA3E6" />
        <path d="M2 1H13.8L42 43H30.2L2 1Z" fill="#5BA3E6" />
        <path d="M31.8 1H42V35.2L31.8 20V1Z" fill="#5BA3E6" />
      </svg>
    );
  }

  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 512 512"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      class={className}
      role={title ? 'img' : undefined}
      aria-label={title}
      aria-hidden={title ? undefined : 'true'}
    >
      <rect width="512" height="512" rx="96" fill="#5BA3E6" />
      <g transform="translate(96 96) scale(7.2727)">
        <path d="M2 8.8L12.2 24V43H2V8.8Z" fill="#FFFFFF" />
        <path d="M2 1H13.8L42 43H30.2L2 1Z" fill="#FFFFFF" />
        <path d="M31.8 1H42V35.2L31.8 20V1Z" fill="#FFFFFF" />
      </g>
    </svg>
  );
}
