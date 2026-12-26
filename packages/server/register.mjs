// @ts-check
/**
 * Transparent synchronous Node.js ESM loader hook (`module.registerHooks`) for:
 * 1. Compiling TypeScript classes using `@nulweld/server` & `@nulweld/orm` decorators
 *    and constructor parameter properties (`.ts` / `.mts`).
 * 2. Server-side rendering `.tsx` / `.jsx` components directly in Node via `@nulweld/cli`'s
 *    zero-dependency TSX compiler (lowering JSX + browser decorators against `@nulweld/web`).
 * 3. Stubbing `.css` / `.scss` style imports during Node SSR and resolving workspace
 *    `@nulweld/*` bare specifiers without requiring `node_modules`.
 *
 * CLI usage:
 *   node --import @nulweld/server/register server.ts
 *   node --import ./packages/server/register.mjs server.ts
 *
 * Programmatic usage:
 *   import { registerDecoratorHooks, registerSsrHooks, unregisterDecoratorHooks } from '@nulweld/server/register';
 */

import fs from 'node:fs';
import path from 'node:path';
import { createRequire, registerHooks } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  hasCodeDecorator,
  hasParameterProperties,
  needsDecoratorTransform,
  transformDecorators,
  transformDecoratorsDetailed,
  compileDecorators,
} from './decorator-compiler.mjs';

const DEFAULT_EXTENSIONS = ['.ts', '.mts'];
const TSX_EXTENSIONS = ['.tsx', '.jsx'];
const STYLE_EXTENSIONS = ['.css', '.scss'];
const DEFAULT_RUNTIME_IMPORT = new URL('./decorators.js', import.meta.url).href;
const DEFAULT_WEB_RUNTIME_IMPORT = new URL('../core/index.js', import.meta.url).href;
const PACKAGES_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const requireFromHere = createRequire(import.meta.url);

/** @type {{ deregister: () => void, isActive: () => boolean } | null} */
let activeHook = null;

/** @type {{ compileTsx: Function, compileTs: Function } | null} */
let cachedTsxCompiler = null;

// Preload `tsx-compiler.mjs` once during `--import @nulweld/server/register` startup so
// synchronous `load()` hooks never race with user graphs that also statically import `tsx-compiler.mjs`.
try {
  cachedTsxCompiler = await import('../cli/tsx-compiler.mjs');
} catch {
  try {
    cachedTsxCompiler = await import('@nulweld/cli/tsx-compiler.mjs');
  } catch {
    cachedTsxCompiler = null;
  }
}

/** @type {{ exact: Map<string, string>, prefixes: Array<{ prefix: string, dir: string }> } | null} */
let cachedWorkspaceMap = null;

/**
 * Lazily load the zero-dep TSX compiler from sibling `../cli/tsx-compiler.mjs`
 * (or `@nulweld/cli/tsx-compiler.mjs` when installed in `node_modules`).
 */
function loadTsxCompiler() {
  if (cachedTsxCompiler) return cachedTsxCompiler;
  try {
    cachedTsxCompiler = requireFromHere('../cli/tsx-compiler.mjs');
    return cachedTsxCompiler;
  } catch (err) {
    try {
      cachedTsxCompiler = requireFromHere('@nulweld/cli/tsx-compiler.mjs');
      return cachedTsxCompiler;
    } catch {
      throw new Error(
        `Failed to load Nulweld TSX compiler for Node SSR: ${/** @type {any} */ (err)?.message || err}`,
      );
    }
  }
}

/**
 * Discover sibling `@nulweld/*` packages under `packages/` so Node SSR can import
 * `@nulweld/web`, `@nulweld/ui`, `@nulweld/router`, `@nulweld/schema`, etc. with zero `node_modules`.
 */
function getWorkspacePackageMap() {
  if (cachedWorkspaceMap) return cachedWorkspaceMap;
  /** @type {Map<string, string>} */
  const exact = new Map();
  /** @type {Array<{ prefix: string, dir: string }>} */
  const prefixes = [];

  if (fs.existsSync(PACKAGES_DIR) && fs.statSync(PACKAGES_DIR).isDirectory()) {
    for (const entry of fs.readdirSync(PACKAGES_DIR, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const pkgDir = path.join(PACKAGES_DIR, entry.name);
      const pkgPath = path.join(pkgDir, 'package.json');
      if (!fs.existsSync(pkgPath)) continue;
      try {
        const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
        const name = pkg?.name;
        if (typeof name !== 'string' || !name.startsWith('@nulweld/')) continue;
        const exportsField = pkg.exports;
        if (exportsField && typeof exportsField === 'object' && !Array.isArray(exportsField)) {
          for (const [subKey, targetVal] of Object.entries(exportsField)) {
            const rawTarget =
              typeof targetVal === 'string'
                ? targetVal
                : (targetVal && typeof targetVal === 'object' ? (targetVal.default || targetVal.import) : null);
            if (typeof rawTarget !== 'string') continue;
            if (subKey === '.') {
              exact.set(name, path.resolve(pkgDir, rawTarget));
            } else if (subKey.startsWith('./')) {
              const cleanSub = subKey.slice(2);
              if (cleanSub.endsWith('/*') && rawTarget.endsWith('/*')) {
                prefixes.push({
                  prefix: `${name}/${cleanSub.slice(0, -1)}`,
                  dir: path.resolve(pkgDir, rawTarget.slice(0, -1)),
                });
              } else {
                exact.set(`${name}/${cleanSub}`, path.resolve(pkgDir, rawTarget));
              }
            }
          }
        } else if (typeof pkg.main === 'string') {
          exact.set(name, path.resolve(pkgDir, pkg.main));
        }
      } catch {
        // Ignore malformed package manifests
      }
    }
  }

  cachedWorkspaceMap = { exact, prefixes };
  return cachedWorkspaceMap;
}

/**
 * Resolve a bare `@nulweld/*` specifier to a sibling workspace file path if present.
 * @param {string} specifier
 * @returns {string | null}
 */
export function resolveWorkspaceNulweldSpecifier(specifier) {
  if (typeof specifier !== 'string' || !specifier.startsWith('@nulweld/')) return null;
  const { exact, prefixes } = getWorkspacePackageMap();
  const hit = exact.get(specifier);
  if (hit && fs.existsSync(hit)) return hit;
  for (let i = 0; i < prefixes.length; i++) {
    const entry = prefixes[i];
    if (specifier.startsWith(entry.prefix)) {
      const rest = specifier.slice(entry.prefix.length);
      if (rest.includes('..') || rest.includes('\\') || rest.includes('\0')) return null;
      const candidate = path.resolve(entry.dir, rest);
      const rel = path.relative(entry.dir, candidate);
      if (!rel.startsWith('..') && !path.isAbsolute(rel) && fs.existsSync(candidate)) {
        return candidate;
      }
    }
  }
  return null;
}

/**
 * Determine whether a file path matches any of the configured extensions
 * (always excluding `.d.ts` and `.d.mts` declaration files).
 * @param {string} pathname
 * @param {string[]} extensions
 * @returns {boolean}
 */
function matchesExtension(pathname, extensions) {
  const lower = pathname.toLowerCase();
  if (lower.endsWith('.d.ts') || lower.endsWith('.d.mts')) return false;
  for (let i = 0; i < extensions.length; i++) {
    if (lower.endsWith(extensions[i])) return true;
  }
  return false;
}

/**
 * Detect whether a decorated `.ts`/`.mts` module imports frontend `@nulweld/web` decorators
 * (`@Component`, `@Signal`, `@Computed`, `@Effect`) rather than `@nulweld/server` decorators.
 * @param {string} source
 * @returns {boolean}
 */
function usesWebDecoratorsOnly(source) {
  const importsWeb = /from\s+['"](?:@nulweld\/web|\.\.?\/[^'"]*core\/index\.js)['"]/.test(source);
  const importsServer = /from\s+['"](?:@nulweld\/server(?:\/decorators)?|\.\.?\/[^'"]*server\/(?:index|decorators)\.js)['"]/.test(source);
  return importsWeb && !importsServer;
}

/**
 * Register the synchronous `module.registerHooks({ resolve, load })` decorator & SSR `.tsx` loader hook.
 * Idempotent by default: returns the existing handle if already registered unless `force: true`.
 *
 * @param {{
 *   extensions?: string[],
 *   tsx?: boolean,
 *   stubStyles?: boolean,
 *   resolveWorkspacePackages?: boolean,
 *   include?: (filename: string) => boolean,
 *   exclude?: (filename: string) => boolean,
 *   runtimeImport?: string,
 *   webRuntimeImport?: string,
 *   onWarning?: (warning: string) => void,
 *   force?: boolean,
 * }} [options={}]
 * @returns {{ deregister: () => void, isActive: () => boolean }}
 */
const KNOWN_RESOLVE_EXTENSIONS = new Set([
  '.js', '.mjs', '.cjs', '.jsx',
  '.ts', '.mts', '.cts', '.tsx',
  '.json', '.css', '.scss', '.sass', '.less',
  '.wasm', '.node',
]);

export function registerDecoratorHooks(options = {}) {
  const hasCustomOptions = Boolean(
    options &&
    typeof options === 'object' &&
    Object.keys(options).some((k) => k !== 'force' && /** @type {any} */ (options)[k] !== undefined),
  );
  if (activeHook && activeHook.isActive() && !options.force && !hasCustomOptions) {
    return activeHook;
  }
  if (activeHook && activeHook.isActive()) {
    activeHook.deregister();
  }

  if (typeof registerHooks !== 'function') {
    throw new Error(
      '@nulweld/server/register requires Node.js with module.registerHooks support (Node >= 22.15 / Node 24+).',
    );
  }

  const extensions = Array.isArray(options.extensions) && options.extensions.length > 0
    ? options.extensions.map((ext) => ext.toLowerCase())
    : DEFAULT_EXTENSIONS;
  const enableTsx = options.tsx !== false;
  const enableStubStyles = options.stubStyles !== false;
  const enableWorkspaceResolve = options.resolveWorkspacePackages !== false;
  const runtimeImport = options.runtimeImport ?? DEFAULT_RUNTIME_IMPORT;
  const webRuntimeImport = options.webRuntimeImport ?? DEFAULT_WEB_RUNTIME_IMPORT;
  const include = typeof options.include === 'function' ? options.include : null;
  const exclude = typeof options.exclude === 'function'
    ? options.exclude
    : (filename) => filename.includes('/node_modules/') || filename.includes('\\node_modules\\');
  const onWarning = typeof options.onWarning === 'function'
    ? options.onWarning
    : (msg) => { console.warn(msg); };

  let active = true;

  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (!active || typeof specifier !== 'string') {
        return nextResolve(specifier, context);
      }

      try {
        return nextResolve(specifier, context);
      } catch (err) {
        // 1. Resolve bare `@nulweld/*` specifiers against sibling workspace `packages/` (zero node_modules)
        if (enableWorkspaceResolve && specifier.startsWith('@nulweld/')) {
          const target = resolveWorkspaceNulweldSpecifier(specifier);
          if (target) {
            return {
              url: pathToFileURL(target).href,
              shortCircuit: true,
            };
          }
        }

        // 2. Resolve extensionless relative imports (including dotted filenames like `./orders.service`
        //    and directory `index.tsx` / `index.ts`) during SSR & decorated Node execution
        if (
          enableTsx &&
          (specifier.startsWith('./') || specifier.startsWith('../')) &&
          context.parentURL &&
          context.parentURL.startsWith('file:') &&
          !KNOWN_RESOLVE_EXTENSIONS.has(path.posix.extname(specifier).toLowerCase())
        ) {
          const parentDir = path.dirname(fileURLToPath(context.parentURL));
          const probeExts = ['.tsx', '.ts', '.jsx', '.js', '.mjs'];
          for (const ext of probeExts) {
            const candidate = path.resolve(parentDir, specifier + ext);
            if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
              return {
                url: pathToFileURL(candidate).href,
                shortCircuit: true,
              };
            }
          }
          const dirCandidate = path.resolve(parentDir, specifier);
          if (fs.existsSync(dirCandidate) && fs.statSync(dirCandidate).isDirectory()) {
            for (const ext of probeExts) {
              const indexCandidate = path.join(dirCandidate, 'index' + ext);
              if (fs.existsSync(indexCandidate) && fs.statSync(indexCandidate).isFile()) {
                return {
                  url: pathToFileURL(indexCandidate).href,
                  shortCircuit: true,
                };
              }
            }
          }
        }

        throw err;
      }
    },

    load(url, context, nextLoad) {
      if (!active || typeof url !== 'string' || !url.startsWith('file:')) {
        return nextLoad(url, context);
      }

      let parsed;
      try {
        parsed = new URL(url);
      } catch {
        return nextLoad(url, context);
      }

      const pathname = parsed.pathname;

      // 1. Stub `.css` / `.scss` side-effect imports cleanly in Node SSR
      if (enableStubStyles && matchesExtension(pathname, STYLE_EXTENSIONS)) {
        const filename = fileURLToPath(parsed);
        if (exclude && exclude(filename)) return nextLoad(url, context);
        if (include && !include(filename)) return nextLoad(url, context);
        return {
          format: 'module',
          source: 'export default "";\n',
          shortCircuit: true,
        };
      }

      // 2. Compile `.tsx` / `.jsx` natively for Node SSR (JSX -> h/Fragment + browser decorators)
      if (enableTsx && matchesExtension(pathname, TSX_EXTENSIONS)) {
        const filename = fileURLToPath(parsed);
        if (exclude && exclude(filename)) return nextLoad(url, context);
        if (include && !include(filename)) return nextLoad(url, context);
        const raw = fs.readFileSync(filename, 'utf8');
        const { compileTsx } = loadTsxCompiler();
        const compiled = compileTsx(raw, filename, {
          importSource: webRuntimeImport,
          runtimeImport: webRuntimeImport,
          onWarning,
        });
        return {
          format: 'module',
          source: compiled,
          shortCircuit: true,
        };
      }

      // 3. Lower decorated `.ts` / `.mts` files (server decorators or browser `@nulweld/web` decorators)
      if (!matchesExtension(pathname, extensions)) {
        return nextLoad(url, context);
      }

      const filename = fileURLToPath(parsed);
      if (exclude && exclude(filename)) {
        return nextLoad(url, context);
      }
      if (include && !include(filename)) {
        return nextLoad(url, context);
      }

      const raw = fs.readFileSync(filename, 'utf8');

      // Fast-path bailout: zero transform overhead for plain native TypeScript files
      if (!needsDecoratorTransform(raw)) {
        return nextLoad(url, context);
      }

      const targetRuntimeImport = usesWebDecoratorsOnly(raw) ? webRuntimeImport : runtimeImport;
      const compiled = compileDecorators(raw, filename, {
        importSource: targetRuntimeImport,
        onWarning,
      });

      return {
        format: 'module',
        source: compiled,
        shortCircuit: true,
      };
    },
  });

  const handle = {
    deregister() {
      if (!active) return;
      active = false;
      hooks.deregister();
      if (activeHook === handle) {
        activeHook = null;
      }
    },
    isActive() {
      return active;
    },
  };

  activeHook = handle;
  return handle;
}

/**
 * Semantic alias for `registerDecoratorHooks(options)` emphasizing Node `.tsx` / `.scss` / `@nulweld/*` SSR support.
 */
export const registerSsrHooks = registerDecoratorHooks;

/**
 * Unregister the active decorator/SSR loader hook, if registered.
 */
export function unregisterDecoratorHooks() {
  if (activeHook) {
    activeHook.deregister();
  }
}

/**
 * Check whether the decorator/SSR loader hook is currently active.
 * @returns {boolean}
 */
export function isDecoratorHookRegistered() {
  return Boolean(activeHook && activeHook.isActive());
}

// Re-export compiler utilities for programmatic / CLI (`nulweld build`) consumption
export {
  hasCodeDecorator,
  hasParameterProperties,
  needsDecoratorTransform,
  transformDecorators,
  transformDecoratorsDetailed,
  compileDecorators,
};

// Auto-register on import so `node --import @nulweld/server/register server.ts` works immediately
registerDecoratorHooks();
