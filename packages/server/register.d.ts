/**
 * TypeScript declarations for `@nulweld/server/register` — zero-dependency
 * `module.registerHooks` decorator & constructor parameter-type loader.
 */

export interface DecoratorHookHandle {
  /** Deregister the active `module.registerHooks` loader hook. */
  deregister(): void;
  /** Returns `true` while this hook registration is active. */
  isActive(): boolean;
}

export interface RegisterDecoratorHooksOptions {
  /** File extensions to inspect for decorator lowering (default: `['.ts', '.mts']`). `.d.ts`/`.d.mts` are always excluded. */
  extensions?: string[];
  /** Compile `.tsx` / `.jsx` components in Node for SSR (default: `true`). */
  tsx?: boolean;
  /** Stub `.css` / `.scss` side-effect imports in Node SSR (default: `true`). */
  stubStyles?: boolean;
  /** Resolve bare `@nulweld/*` specifiers against sibling workspace `packages/` (default: `true`). */
  resolveWorkspacePackages?: boolean;
  /** Optional predicate restricting which file paths are compiled. */
  include?: (filename: string) => boolean;
  /** Optional predicate skipping matching file paths (default skips `node_modules`). */
  exclude?: (filename: string) => boolean;
  /** Module specifier or file URL imported for server `__apply*Decorators` runtime helpers. */
  runtimeImport?: string;
  /** Module specifier or file URL imported for browser `h`/`Fragment` & `@nulweld/web` decorator helpers. */
  webRuntimeImport?: string;
  /** Callback invoked on compiler warnings (e.g. `import type` used for a constructor DI token). */
  onWarning?: (warning: string) => void;
  /** Replace an existing active hook registration if `true`. */
  force?: boolean;
}

export interface TransformDecoratorsOptions {
  /** Source filename used in diagnostics and warnings. */
  filename?: string;
  /** Callback invoked on compiler warnings. */
  onWarning?: (warning: string) => void;
}

export interface TransformDecoratorsResult {
  /** Transformed TypeScript/JavaScript source code. */
  code: string;
  /** `true` if any class, decorator, or constructor parameter property was lowered. */
  transformed: boolean;
  /** `true` if `__applyClassDecorators` is referenced in `code`. */
  usesClassHelper: boolean;
  /** `true` if `__applyMemberDecorators` is referenced in `code`. */
  usesMemberHelper: boolean;
  /** `true` if `__applyParamDecorators` is referenced in `code`. */
  usesParamHelper: boolean;
  /** Collected compiler warnings (e.g. `import type` constructor DI tokens). */
  warnings: string[];
}

export interface CompileDecoratorsOptions {
  /** Module specifier or file URL imported for `__apply*Decorators` helpers. */
  importSource?: string;
  /** Automatically inject hoisted ESM helper imports when needed (default: `true`). */
  autoImport?: boolean;
  /** Run Node built-in `stripTypeScriptTypes` after lowering decorators (default: `true`). */
  stripTypes?: boolean;
  /** Callback invoked on compiler warnings. */
  onWarning?: (warning: string) => void;
}

/**
 * Register the synchronous `module.registerHooks({ load })` decorator transform hook.
 * Importing `@nulweld/server/register` auto-invokes this once so
 * `node --import @nulweld/server/register server.ts` works out of the box.
 */
export function registerDecoratorHooks(options?: RegisterDecoratorHooksOptions): DecoratorHookHandle;

/** Semantic alias for `registerDecoratorHooks` emphasizing Node `.tsx` / `.scss` / `@nulweld/*` SSR support. */
export function registerSsrHooks(options?: RegisterDecoratorHooksOptions): DecoratorHookHandle;

/** Resolve a bare `@nulweld/*` specifier against sibling workspace `packages/` (or `null` if absent). */
export function resolveWorkspaceNulweldSpecifier(specifier: string): string | null;

/** Resolve a bare workspace library specifier (e.g. `@workspace/erp-shared`) to a disk path (or `null` if absent). */
export function resolveWorkspaceLibSpecifier(specifier: string, parentURL?: string): string | null;

/** Unregister the currently active decorator loader hook, if any. */
export function unregisterDecoratorHooks(): void;

/** Returns `true` if the decorator loader hook is currently active. */
export function isDecoratorHookRegistered(): boolean;

/** Fast-path check returning `true` iff `source` contains `@` outside strings, comments, templates, and regexes. */
export function hasCodeDecorator(source: string): boolean;

/** Fast-path check returning `true` iff `source` contains TypeScript constructor parameter properties. */
export function hasParameterProperties(source: string): boolean;

/** Fast-path check returning `true` iff `source` needs decorator, parameter-property, or `accessor` lowering. */
export function needsDecoratorTransform(source: string): boolean;

/** Lower decorators and constructor parameter properties without stripping TypeScript types. */
export function transformDecorators(source: string, options?: TransformDecoratorsOptions): string;

/** Lower decorators and constructor parameter properties and return detailed transform metadata + warnings. */
export function transformDecoratorsDetailed(
  source: string,
  options?: TransformDecoratorsOptions,
): TransformDecoratorsResult;

/** Compile a decorated TypeScript module into runnable ESM JavaScript using Node's `stripTypeScriptTypes`. */
export function compileDecorators(
  source: string,
  filename?: string,
  options?: CompileDecoratorsOptions,
): string;
