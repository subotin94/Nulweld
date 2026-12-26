export interface NulweldLogoProps {
  size?: number;
  class?: string;
  title?: string;
}

/**
 * Official Nulweld flat `#5BA3E6` "N" brand mark (`viewBox="0 0 44 44"`).
 */
export function NulweldLogo({ size = 28, class: className, title }: NulweldLogoProps) {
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
