// @ts-check
/**
 * Transparent synchronous Node.js ESM loader hook (`module.registerHooks`) for
 * compiling TypeScript classes using `@nulweld/server` & `@nulweld/orm` decorators
 * and constructor parameter properties on Node v22.21.1+ and Node 24+.
 *
 * CLI usage:
 *   node --import @nulweld/server/register server.ts
 *   node --import ./packages/server/register.mjs server.ts
 *
 * Programmatic usage:
 *   import { registerDecoratorHooks, unregisterDecoratorHooks } from '@nulweld/server/register';
 */

import fs from 'node:fs';
import { registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';
import {
  hasCodeDecorator,
  hasParameterProperties,
  needsDecoratorTransform,
  transformDecorators,
  transformDecoratorsDetailed,
  compileDecorators,
} from './decorator-compiler.mjs';

const DEFAULT_EXTENSIONS = ['.ts', '.mts'];
const DEFAULT_RUNTIME_IMPORT = new URL('./decorators.js', import.meta.url).href;

/** @type {{ deregister: () => void, isActive: () => boolean } | null} */
let activeHook = null;

/**
 * Determine whether a file path matches the configured TypeScript extensions
 * (always excluding `.d.ts` and `.d.mts` declaration files).
 * @param {string} pathname
 * @param {string[]} extensions
 * @returns {boolean}
 */
function matchesTsExtension(pathname, extensions) {
  const lower = pathname.toLowerCase();
  if (lower.endsWith('.d.ts') || lower.endsWith('.d.mts')) return false;
  for (let i = 0; i < extensions.length; i++) {
    if (lower.endsWith(extensions[i])) return true;
  }
  return false;
}

/**
 * Register the synchronous `module.registerHooks({ load })` decorator transform hook.
 * Idempotent by default: returns the existing handle if already registered unless `force: true`.
 *
 * @param {{
 *   extensions?: string[],
 *   include?: (filename: string) => boolean,
 *   exclude?: (filename: string) => boolean,
 *   runtimeImport?: string,
 *   onWarning?: (warning: string) => void,
 *   force?: boolean,
 * }} [options={}]
 * @returns {{ deregister: () => void, isActive: () => boolean }}
 */
export function registerDecoratorHooks(options = {}) {
  if (activeHook && activeHook.isActive() && !options.force) {
    return activeHook;
  }
  if (activeHook && activeHook.isActive() && options.force) {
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
  const runtimeImport = options.runtimeImport ?? DEFAULT_RUNTIME_IMPORT;
  const include = typeof options.include === 'function' ? options.include : null;
  const exclude = typeof options.exclude === 'function'
    ? options.exclude
    : (filename) => filename.includes('/node_modules/') || filename.includes('\\node_modules\\');
  const onWarning = typeof options.onWarning === 'function'
    ? options.onWarning
    : (msg) => { console.warn(msg); };

  let active = true;

  const hooks = registerHooks({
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

      if (!matchesTsExtension(parsed.pathname, extensions)) {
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

      const compiled = compileDecorators(raw, filename, {
        importSource: runtimeImport,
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
 * Unregister the active decorator loader hook, if registered.
 */
export function unregisterDecoratorHooks() {
  if (activeHook) {
    activeHook.deregister();
  }
}

/**
 * Check whether the decorator loader hook is currently active.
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
