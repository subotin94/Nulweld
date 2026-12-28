export const GITHUB_REPO_URL = 'https://github.com/subotin94/Nulweld';
export const GITHUB_ISSUES_URL = 'https://github.com/subotin94/Nulweld/issues';
export const NPM_PACKAGE_URL = 'https://www.npmjs.com/package/nulweld';
export const NPM_CREATE_PACKAGE_URL = 'https://www.npmjs.com/package/create-nulweld';

export function getNpmPackageUrl(packageName: string): string {
  return `https://www.npmjs.com/package/${packageName}`;
}

export interface GitHubIconProps {
  readonly size?: number;
  readonly class?: string;
}

export interface NpmIconProps {
  readonly size?: number;
  readonly class?: string;
}

/**
 * Clean monochrome GitHub octocat mark (`fill="currentColor"`), zero external dependencies.
 */
export function GitHubIcon({ size = 16, class: cls }: GitHubIconProps) {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="currentColor"
      class={cls ? `nw-github-icon ${cls}` : 'nw-github-icon'}
      aria-hidden="true"
    >
      <path d="M12 .5C5.65.5.5 5.65.5 12c0 5.08 3.29 9.39 7.86 10.91.58.11.79-.25.79-.56 0-.28-.01-1.02-.02-2-3.2.7-3.87-1.54-3.87-1.54-.52-1.33-1.28-1.68-1.28-1.68-1.04-.71.08-.7.08-.7 1.15.08 1.76 1.18 1.76 1.18 1.03 1.76 2.69 1.25 3.35.96.1-.74.4-1.25.73-1.54-2.55-.29-5.24-1.28-5.24-5.68 0-1.25.45-2.28 1.18-3.08-.12-.29-.51-1.46.11-3.04 0 0 .97-.31 3.16 1.18a10.96 10.96 0 0 1 5.76 0c2.2-1.49 3.16-1.18 3.16-1.18.62 1.58.23 2.75.11 3.04.74.8 1.18 1.83 1.18 3.08 0 4.41-2.69 5.38-5.26 5.67.41.36.78 1.06.78 2.13 0 1.54-.01 2.78-.01 3.16 0 .31.21.67.8.56A11.51 11.51 0 0 0 23.5 12C23.5 5.65 18.35.5 12 .5Z" />
    </svg>
  );
}

/**
 * Clean monochrome npm square emblem (`fill="currentColor"`), zero external dependencies.
 */
export function NpmIcon({ size = 16, class: cls }: NpmIconProps) {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="currentColor"
      class={cls ? `nw-npm-icon ${cls}` : 'nw-npm-icon'}
      aria-hidden="true"
    >
      <path d="M2 2h20v20H2V2zm4 4v12h6V9h3v9h3V6H6z" />
    </svg>
  );
}
