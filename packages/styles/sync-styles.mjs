#!/usr/bin/env node
// @ts-check
/**
 * Zero-dependency Nulweld Styles Sync & Compiler Pipeline.
 *
 * Compiles design tokens, global base styles, and ALL component SCSS
 * stylesheets from a Nulweld theme SCSS source directory (`--from <path>` or
 * `NULWELD_THEME_DIR`) using only Node.js built-ins and `packages/cli/scss-compiler.mjs`.
 *
 * Usage:
 *   node packages/styles/sync-styles.mjs [--from <path>]
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { compileScss } from '../cli/scss-compiler.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const LAYER_HEADER = '@layer nc.reset, nc.tokens, nc.base, nc.components;';
const SAFE_IDENT_RE = /^[a-zA-Z0-9_-]+$/;
const SAFE_CUSTOM_TOKEN_KEY_RE = /^[a-zA-Z0-9-]+$/;
const ALLOWED_DIRECT_CSS_PROP_KEYS = new Set(['_color-scheme']);
const SAFE_SELECTOR_RE = /^[a-zA-Z0-9_\s,.*#:\[\]="'>+~()-]+$/;
const UNSAFE_CSS_VALUE_CHARS_RE = /[\x00-\x08\x0a-\x1f\x7f{};]/;
const FORBIDDEN_CSS_AT_RULE_RE = /@(?:import|charset|namespace)\b/i;
const FORBIDDEN_CSS_FUNC_RE = /(?<![a-zA-Z0-9_-])(?:-[a-z0-9-]+-)?(?:image-set|image|src|expression)\s*\(/i;
const CSS_URL_SCHEME_RE = /^[a-z][a-z0-9+.-]*:/i;

/**
 * Enforce `/^[a-zA-Z0-9_-]+$/` on theme/component identifiers to prevent path traversal
 * and CSS selector injection.
 * @param {string} value
 * @param {string} label
 * @returns {string}
 */
function assertSafeIdentifier(value, label) {
  if (typeof value !== 'string' || !SAFE_IDENT_RE.test(value)) {
    throw new Error(`Invalid ${label}: "${value}" (expected /^[a-zA-Z0-9_-]+$/)`);
  }
  return value;
}

/**
 * Enforce strict token key syntax on Sass map / CSS custom property token keys to prevent
 * CSS property-name injection and arbitrary `:root` property emission. Only explicitly
 * allowlisted `_`-prefixed direct CSS properties (`_color-scheme`) are permitted.
 * @param {string} key
 * @param {string} [label]
 * @returns {string}
 */
export function assertSafeTokenKey(key, label = 'Sass map key') {
  if (typeof key !== 'string') {
    throw new Error(`Invalid ${label}: "${String(key)}"`);
  }
  if (key.startsWith('_')) {
    if (!ALLOWED_DIRECT_CSS_PROP_KEYS.has(key)) {
      throw new Error(
        `Invalid ${label}: "${key}" (disallowed direct CSS property key; allowed: ${[...ALLOWED_DIRECT_CSS_PROP_KEYS].join(', ')})`,
      );
    }
    return key;
  }
  if (!SAFE_CUSTOM_TOKEN_KEY_RE.test(key)) {
    throw new Error(`Invalid ${label}: "${key}" (expected /^[a-zA-Z0-9-]+$/)`);
  }
  return key;
}

/**
 * Reject CSS block breakout, comment injection, control characters, `@import`,
 * backslash escapes, unsafe CSS URL-fetching/script functions (`image-set()`,
 * `-webkit-image-set()`, `image()`, `src()`, `expression()`), and external/modifier/unsafe
 * `url(...)` values while allowing legitimate colors, lengths, numbers, shadows, font stacks,
 * safe local relative `url(...)` references, and `calc`/`rgba`/`color-mix`/`var(...)` expressions.
 * @param {string} value
 * @param {string} [label]
 * @returns {string}
 */
export function assertSafeCssValue(value, label = 'CSS token value') {
  if (typeof value !== 'string') {
    throw new Error(`Invalid ${label}: expected string`);
  }
  const trimmed = value.trim();
  if (
    !trimmed ||
    UNSAFE_CSS_VALUE_CHARS_RE.test(value) ||
    value.includes('/*') ||
    value.includes('*/') ||
    value.includes('\\') ||
    FORBIDDEN_CSS_AT_RULE_RE.test(trimmed) ||
    FORBIDDEN_CSS_FUNC_RE.test(trimmed)
  ) {
    throw new Error(`Unsafe ${label}: "${value}"`);
  }

  let parenDepth = 0;
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (ch === '"' || ch === "'") {
      const q = ch;
      i++;
      let closed = false;
      while (i < trimmed.length) {
        if (trimmed[i] === q) {
          closed = true;
          break;
        }
        i++;
      }
      if (!closed) {
        throw new Error(`Unsafe ${label} (unterminated string): "${value}"`);
      }
      continue;
    }
    if (ch === '(') parenDepth++;
    else if (ch === ')') {
      parenDepth--;
      if (parenDepth < 0) {
        throw new Error(`Unsafe ${label} (unbalanced parentheses): "${value}"`);
      }
    }
  }
  if (parenDepth !== 0) {
    throw new Error(`Unsafe ${label} (unbalanced parentheses): "${value}"`);
  }

  const urlRe = /\burl\s*\(/gi;
  let match;
  while ((match = urlRe.exec(trimmed)) !== null) {
    const openIdx = match.index + match[0].length - 1;
    const closeIdx = findMatchingDelim(trimmed, openIdx, '(', ')');
    if (closeIdx === -1) {
      throw new Error(`Unsafe ${label} (unterminated url()): "${value}"`);
    }
    const inner = trimmed.slice(openIdx + 1, closeIdx).trim();
    if (!inner) {
      throw new Error(`Unsafe ${label} (empty url()): "${value}"`);
    }
    let target;
    if (inner[0] === '"' || inner[0] === "'") {
      const q = inner[0];
      const endQuote = inner.indexOf(q, 1);
      if (endQuote !== inner.length - 1) {
        throw new Error(`Unsafe ${label} (disallowed url() modifier or syntax): "${value}"`);
      }
      target = inner.slice(1, -1).trim();
    } else {
      if (/[\s"'()]/.test(inner)) {
        throw new Error(`Unsafe ${label} (disallowed url() modifier or syntax): "${value}"`);
      }
      target = inner;
    }
    const compact = target.replace(/[\x00-\x20\x7f]+/g, '');
    if (!compact || compact.startsWith('//') || CSS_URL_SCHEME_RE.test(compact)) {
      throw new Error(`Unsafe ${label} (disallowed url()): "${value}"`);
    }
  }

  return trimmed;
}

/**
 * Enforce a strict CSS selector allowlist on component host selectors to prevent
 * CSS block breakout, comment injection, and `$` replacement-pattern expansion.
 * @param {string} value
 * @param {string} [label]
 * @returns {string}
 */
export function assertSafeSelector(value, label = 'component selector') {
  if (
    typeof value !== 'string' ||
    !value.trim() ||
    value.includes('/*') ||
    value.includes('*/') ||
    /[\r\n\f\v{};]/.test(value) ||
    !SAFE_SELECTOR_RE.test(value)
  ) {
    throw new Error(`Invalid ${label}: "${String(value)}"`);
  }
  return value.trim();
}

/**
 * Canonicalize a filesystem path via `fs.realpathSync()`, falling back to canonicalizing
 * the nearest existing ancestor directory (and resolving dangling symlinks) for targets
 * that do not yet exist.
 * @param {string} targetPath
 * @param {number} [depth]
 * @returns {string}
 */
function resolveCanonicalPath(targetPath, depth = 0) {
  if (depth > 40) {
    throw new Error(`Path traversal rejected: too many symlink levels while resolving "${targetPath}"`);
  }
  const abs = path.resolve(targetPath);
  try {
    return fs.realpathSync(abs);
  } catch (err) {
    if (!err || (err.code !== 'ENOENT' && err.code !== 'ENOTDIR')) {
      throw err;
    }
  }

  /** @type {string[]} */
  const suffix = [];
  let cur = abs;
  while (true) {
    try {
      const lst = fs.lstatSync(cur);
      if (lst.isSymbolicLink()) {
        const linkTarget = path.resolve(path.dirname(cur), fs.readlinkSync(cur));
        return resolveCanonicalPath(path.join(linkTarget, ...suffix), depth + 1);
      }
      const realCur = fs.realpathSync(cur);
      return suffix.length > 0 ? path.join(realCur, ...suffix) : realCur;
    } catch (err) {
      if (!err || (err.code !== 'ENOENT' && err.code !== 'ENOTDIR')) {
        throw err;
      }
    }
    const parent = path.dirname(cur);
    if (parent === cur) {
      return abs;
    }
    suffix.unshift(path.basename(cur));
    cur = parent;
  }
}

/**
 * Verify that `targetPath` resolves strictly inside `rootDir`, rejecting lexical traversal
 * as well as symlink and directory-junction escapes via `fs.realpathSync()`.
 * @param {string} rootDir
 * @param {string} targetPath
 * @param {string} label
 * @returns {string}
 */
export function assertPathInside(rootDir, targetPath, label) {
  const resolvedRoot = path.resolve(rootDir);
  const resolvedTarget = path.resolve(targetPath);
  const lexicalRel = path.relative(resolvedRoot, resolvedTarget);
  if (!lexicalRel || lexicalRel === '.' || lexicalRel.startsWith('..') || path.isAbsolute(lexicalRel)) {
    throw new Error(`Path traversal rejected for ${label}: "${targetPath}" escapes "${resolvedRoot}"`);
  }
  const canonicalRoot = resolveCanonicalPath(resolvedRoot);
  const canonicalTarget = resolveCanonicalPath(resolvedTarget);
  const canonicalRel = path.relative(canonicalRoot, canonicalTarget);
  if (
    !canonicalRel ||
    canonicalRel === '.' ||
    canonicalRel.startsWith('..') ||
    path.isAbsolute(canonicalRel)
  ) {
    throw new Error(
      `Path traversal rejected for ${label}: "${targetPath}" resolves to "${canonicalTarget}" outside "${canonicalRoot}"`,
    );
  }
  return canonicalTarget;
}

/**
 * Resolve the theme SCSS source directory using:
 *   1. Explicit `--from` / `options.fromDir`
 *   2. `NULWELD_THEME_DIR` environment variable
 *
 * @param {string} [explicitFromDir]
 * @returns {string}
 */
export function resolveSourceDir(explicitFromDir) {
  const configured = explicitFromDir || process.env.NULWELD_THEME_DIR || '';
  if (configured) {
    return path.resolve(configured);
  }
  throw new Error(
    'Could not locate theme SCSS source. ' +
      'Pass --from <path> or set NULWELD_THEME_DIR=<path-to-theme-src-lib> ' +
      '(expected styles/theming/_mapping.scss).',
  );
}

/**
 * Known upstream SCSS token aliases for minor upstream naming inconsistencies
 * (e.g. `rc-checkbox.scss` referencing `checkbox-icon-color`, `_mapping.scss` referencing
 * `border-radius-lg` / `color-success-focus`, and `rc-button.scss` / `rc-sidenav.scss`
 * scoped custom properties). Only emitted when referenced and missing from upstream maps.
 * @type {Record<string, string>}
 */
const COMPAT_TOKEN_ALIASES = {
  'border-basic-color-1': 'border-basic-color',
  'border-basic-color-4': 'color-basic-600',
  'border-basic-color-5': 'color-basic-700',
  'border-radius-sm': 'radius-sm',
  'border-radius-md': 'radius-md',
  'border-radius-lg': 'radius-lg',
  'text-primary-inverse-color': 'text-control-color',
  'color-success-focus': 'color-success-default',
  'color-warning-focus': 'color-warning-default',
  'color-danger-focus': 'color-danger-default',
  'color-info-focus': 'color-info-default',
  'checkbox-icon-color': 'checkbox-checked-icon-color',
  'input-focus-shadow-color': 'color-primary-transparent-active',
  'ncb-color': 'button-filled-primary-background-color',
  'ncb-color-hover': 'button-filled-primary-hover-background-color',
  'ncb-color-active': 'button-filled-primary-active-background-color',
  'ncb-text-on': 'button-filled-primary-text-color',
  'nc-sidenav-width': 'sidenav-width',
  'nc-sidenav-push-width': 'sidenav-width',
};

/**
 * Nulweld default-theme token overrides applied when assembling the `default` theme map
 * so `syncNulweldStyles()` reproducibly emits WCAG-AA light hint contrast and the
 * Nulweld Fluent/mono font stacks without drift across `tokens.css` and `nulweld-styles.css`.
 * @type {Readonly<Record<string, string>>}
 */
export const DEFAULT_THEME_TOKEN_OVERRIDES = Object.freeze({
  'text-hint-color': 'color-basic-700',
  'font-family-primary':
    "'Segoe UI Variable', 'Segoe UI', ui-sans-serif, -apple-system, BlinkMacSystemFont, 'Inter', 'Roboto', 'Helvetica Neue', sans-serif",
  'font-family-secondary':
    "'Segoe UI Variable', 'Segoe UI', ui-sans-serif, -apple-system, BlinkMacSystemFont, 'Inter', 'Roboto', 'Helvetica Neue', sans-serif",
  'font-family-mono':
    "'JetBrains Mono', 'Cascadia Code', 'Fira Code', ui-monospace, 'SFMono-Regular', 'Consolas', monospace",
});

/**
 * Nulweld dark-theme token overrides applied when assembling the `dark` theme map
 * so `syncNulweldStyles()` reproducibly emits WCAG-AA (>= 4.5:1) contrast on
 * `NcFileUpload` error items and `NcField` success/danger hints in `.nc-theme-dark`.
 * @type {Readonly<Record<string, string>>}
 */
export const DARK_THEME_TOKEN_OVERRIDES = Object.freeze({
  'file-upload-item-error-background': 'alert-danger-subtle-background',
  'input-success-hint-color': 'color-success-300',
  'input-danger-hint-color': 'color-danger-300',
});

/** @param {string} text */
function sha256(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

/**
 * Strip `//` and `/* *\/` comments from Sass source while preserving quoted strings.
 * @param {string} src
 */
function stripSassComments(src) {
  let out = '';
  let i = 0;
  const len = src.length;
  while (i < len) {
    const ch = src[i];
    if (ch === '"' || ch === "'") {
      const q = ch;
      out += ch;
      i++;
      while (i < len) {
        const c = src[i];
        out += c;
        i++;
        if (c === '\\' && i < len) {
          out += src[i++];
          continue;
        }
        if (c === q) break;
      }
      continue;
    }
    if (ch === '/' && src[i + 1] === '/') {
      i += 2;
      while (i < len && src[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && src[i + 1] === '*') {
      i += 2;
      while (i < len && !(src[i] === '*' && src[i + 1] === '/')) {
        if (src[i] === '\n') out += '\n';
        i++;
      }
      i += 2;
      out += ' ';
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

/**
 * Find matching closing delimiter (`)` or `}`) starting at `openIdx`, respecting strings.
 * @param {string} src
 * @param {number} openIdx
 * @param {string} openCh
 * @param {string} closeCh
 */
function findMatchingDelim(src, openIdx, openCh, closeCh) {
  let depth = 0;
  let i = openIdx;
  while (i < src.length) {
    const ch = src[i];
    if (ch === '"' || ch === "'") {
      const q = ch;
      i++;
      while (i < src.length) {
        if (src[i] === '\\') {
          i += 2;
          continue;
        }
        if (src[i] === q) {
          i++;
          break;
        }
        i++;
      }
      continue;
    }
    if (ch === openCh) depth++;
    else if (ch === closeCh) {
      depth--;
      if (depth === 0) return i;
    }
    i++;
  }
  throw new Error(`Unclosed '${openCh}' while parsing Sass source`);
}

/**
 * Split a string by top-level `,` outside strings and parens.
 * @param {string} str
 */
function splitTopLevelCommas(str) {
  /** @type {string[]} */
  const parts = [];
  let start = 0;
  let paren = 0;
  let i = 0;
  while (i < str.length) {
    const ch = str[i];
    if (ch === '"' || ch === "'") {
      const q = ch;
      i++;
      while (i < str.length) {
        if (str[i] === '\\') {
          i += 2;
          continue;
        }
        if (str[i] === q) {
          i++;
          break;
        }
        i++;
      }
      continue;
    }
    if (ch === '(') paren++;
    else if (ch === ')' && paren > 0) paren--;
    else if (ch === ',' && paren === 0) {
      parts.push(str.slice(start, i));
      start = i + 1;
    }
    i++;
  }
  parts.push(str.slice(start));
  return parts;
}

/**
 * Normalize a Sass map value (unwrap `string.unquote('...')`, collapse line wraps).
 * @param {string} raw
 */
function normalizeSassMapValue(raw) {
  let val = raw.trim().replace(/\s+/g, ' ');
  const unquoteMatch = val.match(/^string\.unquote\(\s*(['"])([\s\S]*)\1\s*\)$/);
  if (unquoteMatch) {
    val = unquoteMatch[2].trim();
  }
  return val;
}

/**
 * Parse a Sass map variable declaration (`$varName: ( key: val, ... )`) into an ordered Map.
 * @param {string} source
 * @param {string} varName
 * @returns {Map<string, string>}
 */
function parseSassMap(source, varName) {
  const cleaned = stripSassComments(source);
  const re = new RegExp(`\\$${varName}\\s*:\\s*\\(`);
  const match = re.exec(cleaned);
  if (!match) {
    throw new Error(`Could not find Sass map $${varName}`);
  }
  const openIdx = match.index + match[0].length - 1;
  const closeIdx = findMatchingDelim(cleaned, openIdx, '(', ')');
  const inner = cleaned.slice(openIdx + 1, closeIdx);

  /** @type {Map<string, string>} */
  const entries = new Map();
  for (const rawEntry of splitTopLevelCommas(inner)) {
    const trimmed = rawEntry.trim();
    if (!trimmed) continue;
    const colonIdx = trimmed.indexOf(':');
    if (colonIdx === -1) continue;
    const key = trimmed.slice(0, colonIdx).trim().replace(/^['"]|['"]$/g, '');
    const rawVal = trimmed.slice(colonIdx + 1).trim();
    if (!key) continue;
    assertSafeTokenKey(key, `Sass map key in $${varName}`);
    const normalizedVal = assertSafeCssValue(
      normalizeSassMapValue(rawVal),
      `Sass map value for "${key}" in $${varName}`,
    );
    entries.set(key, normalizedVal);
  }
  return entries;
}

/**
 * Recursively resolve alias chains in a theme map (mirrors `rc-deep-find-value` in `_get-value.scss`).
 * @param {Map<string, string>} themeMap
 * @param {string} value
 * @param {Set<string>} [seen]
 * @returns {string}
 */
function deepResolveValue(themeMap, value, seen = new Set()) {
  if (!value || seen.has(value)) return value;
  if (themeMap.has(value)) {
    seen.add(value);
    const next = themeMap.get(value);
    if (next && next !== value) {
      return deepResolveValue(themeMap, next, seen);
    }
  }
  return value;
}

/**
 * Resolve source layout for either a theme `src/lib` directory or a packaged
 * theme directory.
 * @param {string} fromDir
 */
function resolveSourceLayout(fromDir) {
  const abs = path.resolve(fromDir);
  if (fs.existsSync(path.join(abs, 'styles', 'theming', '_mapping.scss'))) {
    const maybePkgRoot = path.resolve(abs, '../..');
    const pkgRoot = fs.existsSync(path.join(maybePkgRoot, 'package.json'))
      ? maybePkgRoot
      : abs;
    return { libRoot: abs, pkgRoot };
  }
  if (fs.existsSync(path.join(abs, 'src', 'lib', 'styles', 'theming', '_mapping.scss'))) {
    return { libRoot: path.join(abs, 'src', 'lib'), pkgRoot: abs };
  }
  throw new Error(
    `Could not locate theme SCSS source at "${abs}". ` +
      'Expected styles/theming/_mapping.scss (or src/lib/styles/theming/_mapping.scss). ' +
      'Pass --from <path> or set NULWELD_THEME_DIR=<path>.',
  );
}

/**
 * Discover all theme files registered by `styles/_themes.scss` in exact order.
 * @param {string} libRoot
 */
function discoverThemes(libRoot) {
  const themesEntry = assertPathInside(libRoot, path.join(libRoot, 'styles', '_themes.scss'), 'themes entry');
  const content = stripSassComments(fs.readFileSync(themesEntry, 'utf8'));
  /** @type {Array<{ name: string, parent: string | null, file: string, raw: string, map: Map<string, string> }>} */
  const themes = [];

  for (const m of content.matchAll(/@use\s+['"]themes\/([^'"]+)['"]\s*;/g)) {
    const stem = m[1].replace(/\.scss$/i, '').replace(/^_/, '');
    assertSafeIdentifier(stem, 'theme stem');
    const file = assertPathInside(
      libRoot,
      path.join(libRoot, 'styles', 'themes', `_${stem}.scss`),
      `theme file "${stem}"`,
    );
    if (!fs.existsSync(file)) continue;
    const raw = fs.readFileSync(file, 'utf8');
    const map = parseSassMap(raw, 'theme');
    const regMatch = stripSassComments(raw).match(
      /rc-register-theme\(\s*\$theme\s*,\s*([a-zA-Z0-9_-]+)(?:\s*,\s*([a-zA-Z0-9_-]+))?\s*\)/,
    );
    const name = assertSafeIdentifier(regMatch ? regMatch[1] : stem, 'theme name');
    const parent =
      regMatch && regMatch[2] && regMatch[2] !== 'null'
        ? assertSafeIdentifier(regMatch[2], 'parent theme name')
        : null;
    themes.push({ name, parent, file, raw, map });
  }

  if (themes.length === 0) {
    throw new Error(`No themes found in ${themesEntry}`);
  }
  return themes;
}

/**
 * Extract primary component/directive selector from a `.ts` source file.
 * Prefers the selector matching `rc-<folder>` when multiple components live in one file.
 * @param {string} tsFile
 * @param {string} folder
 * @returns {string | null}
 */
function readComponentSelectorFromTs(tsFile, folder) {
  if (!fs.existsSync(tsFile)) return null;
  const src = fs.readFileSync(tsFile, 'utf8');
  const selectors = [
    ...src.matchAll(
      /@(?:Component|Directive)\s*\(\s*\{[\s\S]*?selector\s*:\s*(?:\/\/[^\n]*\n\s*)?['"`]([^'"`]+)['"`]/g,
    ),
  ].map((m) => m[1].trim());
  if (selectors.length === 0) return null;

  const exact = selectors.find((s) => s === `rc-${folder}`);
  if (exact) return exact;
  const containing = selectors.find((s) => s.includes(`rc-${folder}`));
  if (containing) return containing;
  const attrDirective = selectors.find((s) => /\[rc[A-Z]/.test(s));
  if (attrDirective) return attrDirective;
  return selectors[selectors.length - 1];
}

/**
 * Discover all component folders, SCSS files, and real selectors from `src/index.ts`
 * (or `ai-index/components.md` when syncing from a packaged theme directory).
 * Zero directory scanning (`Get-ChildItem`) required.
 * @param {string} libRoot
 * @param {string} pkgRoot
 */
function discoverComponentStyles(libRoot, pkgRoot) {
  /** @type {Map<string, { folder: string, scssFile: string, selector: string }>} */
  const found = new Map();

  // Primary: parse `src/index.ts` exports (source workspace)
  const srcIndexCandidate = path.join(pkgRoot, 'src', 'index.ts');
  if (fs.existsSync(srcIndexCandidate)) {
    const srcIndex = assertPathInside(pkgRoot, srcIndexCandidate, 'src/index.ts');
    const indexSrc = fs.readFileSync(srcIndex, 'utf8');
    for (const m of indexSrc.matchAll(/from\s+['"]\.\/lib\/([^/'"]+)\/([^'"]+)['"]/g)) {
      const folder = m[1];
      const tsStem = m[2];
      if (folder === 'styles' || folder === 'theme' || folder === 'security') {
        continue;
      }
      assertSafeIdentifier(folder, 'component folder');
      if (
        !tsStem ||
        tsStem.includes('\\') ||
        tsStem.startsWith('/') ||
        /^[a-zA-Z]:/.test(tsStem) ||
        path.isAbsolute(tsStem) ||
        tsStem.split('/').some((seg) => !seg || seg === '.' || seg === '..')
      ) {
        throw new Error(`Invalid component module path "${tsStem}" in src/index.ts`);
      }
      const scssFile = assertPathInside(
        libRoot,
        path.join(libRoot, folder, `rc-${folder}.scss`),
        `component stylesheet "${folder}"`,
      );
      if (!fs.existsSync(scssFile)) continue;

      const tsFile = assertPathInside(
        libRoot,
        path.join(libRoot, folder, `${tsStem}.ts`),
        `component source "${folder}/${tsStem}"`,
      );
      const selector = readComponentSelectorFromTs(tsFile, folder);
      if (!found.has(folder)) {
        found.set(folder, {
          folder,
          scssFile,
          selector: assertSafeSelector(selector || `rc-${folder}`, `component selector "${folder}"`),
        });
      } else if (selector && (selector === `rc-${folder}` || selector.includes(`rc-${folder}`))) {
        const entry = found.get(folder);
        if (entry && entry.selector !== `rc-${folder}`) {
          entry.selector = assertSafeSelector(selector, `component selector "${folder}"`);
        }
      }
    }
  }

  // Fallback / npm package: parse `ai-index/components.md`
  const aiIndexCandidate = path.join(pkgRoot, 'ai-index', 'components.md');
  if (fs.existsSync(aiIndexCandidate)) {
    const aiIndex = assertPathInside(pkgRoot, aiIndexCandidate, 'ai-index/components.md');
    const md = fs.readFileSync(aiIndex, 'utf8');
    const blocks = md.split(/\n---\n/);
    for (const block of blocks) {
      const selMatch = block.match(/\*\*Selector:\*\*\s*`([^`]+)`/);
      const fileMatch = block.match(/\*\*File:\*\*\s*`?src\/lib\/([^/\s`]+)\//);
      if (!fileMatch) continue;
      const folder = assertSafeIdentifier(fileMatch[1], 'component folder');
      const scssFile = assertPathInside(
        libRoot,
        path.join(libRoot, folder, `rc-${folder}.scss`),
        `component stylesheet "${folder}"`,
      );
      if (!fs.existsSync(scssFile)) continue;
      if (!found.has(folder)) {
        found.set(folder, {
          folder,
          scssFile,
          selector: assertSafeSelector(
            selMatch ? selMatch[1].trim() : `rc-${folder}`,
            `component selector "${folder}"`,
          ),
        });
      }
    }
  }

  return Array.from(found.values()).sort((a, b) => a.folder.localeCompare(b.folder));
}

/**
 * Expand `@include rc-component-animation(...)` calls faithfully to `styles/theming/_animation.scss`.
 * Handles both space-separated (`border-color box-shadow`) and comma-separated
 * (`background-color, border-color, color`) property lists, plus `$speed`, `$duration`, `$timing`.
 * @param {string} src
 */
function expandComponentAnimations(src) {
  let out = '';
  let i = 0;
  const marker = '@include rc-component-animation(';

  while (i < src.length) {
    const idx = src.indexOf(marker, i);
    if (idx === -1) {
      out += src.slice(i);
      break;
    }
    out += src.slice(i, idx);
    const openIdx = idx + marker.length - 1;
    const closeIdx = findMatchingDelim(src, openIdx, '(', ')');
    const rawArgs = src.slice(openIdx + 1, closeIdx);

    // Advance past trailing semicolon
    let next = closeIdx + 1;
    while (next < src.length && /\s/.test(src[next])) next++;
    if (src[next] === ';') next++;

    const argParts = splitTopLevelCommas(rawArgs)
      .map((p) => p.trim())
      .filter(Boolean);

    /** @type {string[]} */
    const props = [];
    let speed = 'fast';
    let duration = null;
    let timing = 'var(--transition-timing)';

    for (const part of argParts) {
      const kwMatch = part.match(/^\$(speed|duration|timing)\s*:\s*([\s\S]+)$/);
      if (kwMatch) {
        const key = kwMatch[1];
        const val = kwMatch[2].trim().replace(/^['"]|['"]$/g, '');
        if (key === 'speed') speed = val;
        else if (key === 'duration') duration = val;
        else if (key === 'timing') timing = val;
      } else {
        // Property list may be space-separated inside one argument OR individual comma args
        for (const p of part.split(/\s+/).filter(Boolean)) {
          props.push(p);
        }
      }
    }

    const durToken =
      duration ||
      (speed === 'medium'
        ? 'var(--transition-duration-medium)'
        : speed === 'normal'
          ? 'var(--transition-duration-normal)'
          : speed === 'slow'
            ? 'var(--transition-duration-slow)'
            : 'var(--transition-duration-fast)');

    const transitionList = props.map((p) => `${p} ${durToken} ${timing}`).join(', ');
    out += `@media (prefers-reduced-motion: no-preference) { transition: ${transitionList}; }`;
    i = next;
  }

  return out;
}

/**
 * Unwrap `@include rc-install-component() { ... }` and translate `@include rc-for-theme('dark')`
 * / `@include rc-except-theme('dark')` blocks cleanly.
 * @param {string} src
 */
function expandThemeBlockMixins(src) {
  let result = src;

  // Unwrap `@include rc-install-component() { ... }`
  const installRe = /@include\s+rc-install-component\s*(?:\(\s*\))?\s*\{/g;
  let match;
  while ((match = installRe.exec(result)) !== null) {
    const openIdx = match.index + match[0].length - 1;
    const closeIdx = findMatchingDelim(result, openIdx, '{', '}');
    const inner = result.slice(openIdx + 1, closeIdx);
    result = result.slice(0, match.index) + inner + result.slice(closeIdx + 1);
    installRe.lastIndex = match.index;
  }

  // Translate `@include rc-for-theme('name') { ... }` -> `.rc-theme-name { ... }`
  const forThemeRe = /@include\s+rc-for-theme\(\s*['"]([^'"]+)['"]\s*\)\s*\{/g;
  while ((match = forThemeRe.exec(result)) !== null) {
    const themeName = assertSafeIdentifier(match[1], 'theme name');
    const openIdx = match.index + match[0].length - 1;
    const closeIdx = findMatchingDelim(result, openIdx, '{', '}');
    const inner = result.slice(openIdx + 1, closeIdx);
    result =
      result.slice(0, match.index) +
      `.rc-theme-${themeName} {\n${inner}\n}` +
      result.slice(closeIdx + 1);
    forThemeRe.lastIndex = match.index;
  }

  // Translate `@include rc-except-theme('name') { ... }` -> `:root:not(.rc-theme-name) { ... }`
  const exceptThemeRe = /@include\s+rc-except-theme\(\s*['"]([^'"]+)['"]\s*\)\s*\{/g;
  while ((match = exceptThemeRe.exec(result)) !== null) {
    const themeName = assertSafeIdentifier(match[1], 'theme name');
    const openIdx = match.index + match[0].length - 1;
    const closeIdx = findMatchingDelim(result, openIdx, '{', '}');
    const inner = result.slice(openIdx + 1, closeIdx);
    result =
      result.slice(0, match.index) +
      `:root:not(.rc-theme-${themeName}) {\n${inner}\n}` +
      result.slice(closeIdx + 1);
    exceptThemeRe.lastIndex = match.index;
  }

  return result;
}

/**
 * Expand a balanced functional host pseudo-selector (`:host(...)` or `:host-context(...)`)
 * while respecting nested parentheses, quoted strings, and distributing comma-separated
 * inner/host selectors cleanly across the enclosing selector segment.
 *
 * @param {string} src
 * @param {string} pseudoPrefix e.g. `':host('` or `':host-context('`
 * @param {(innerParts: string[]) => string[]} combineFn
 * @returns {string}
 */
function expandBalancedHostPseudo(src, pseudoPrefix, combineFn) {
  let out = '';
  let i = 0;
  let segStartOut = 0;
  let parenDepth = 0;
  const len = src.length;

  while (i < len) {
    const ch = src[i];
    if (ch === '"' || ch === "'") {
      const q = ch;
      out += ch;
      i++;
      while (i < len) {
        const c = src[i++];
        out += c;
        if (c === '\\' && i < len) {
          out += src[i++];
          continue;
        }
        if (c === q) break;
      }
      continue;
    }

    if (parenDepth === 0 && src.startsWith(pseudoPrefix, i)) {
      const isFunctional = pseudoPrefix.endsWith('(');
      if (!isFunctional) {
        const nextCh = src[i + pseudoPrefix.length] || '';
        if (/[a-zA-Z0-9_-]/.test(nextCh)) {
          out += ch;
          i++;
          continue;
        }
      }
      const closeIdx = isFunctional
        ? findMatchingDelim(src, i + pseudoPrefix.length - 1, '(', ')')
        : i + pseudoPrefix.length - 1;
      const innerParts = isFunctional
        ? splitTopLevelCommas(src.slice(i + pseudoPrefix.length, closeIdx))
            .map((p) => p.trim())
            .filter(Boolean)
        : [];
      const expanded = combineFn(innerParts);

      // Scan remaining selector suffix up to next top-level `,`, `{`, `}`, `;`
      let sufEnd = closeIdx + 1;
      let sParen = 0;
      while (sufEnd < len) {
        const sc = src[sufEnd];
        if (sc === '"' || sc === "'") {
          const q = sc;
          sufEnd++;
          while (sufEnd < len) {
            if (src[sufEnd] === '\\') {
              sufEnd += 2;
              continue;
            }
            if (src[sufEnd++] === q) break;
          }
          continue;
        }
        if (sc === '(') sParen++;
        else if (sc === ')' && sParen > 0) sParen--;
        else if (sParen === 0 && (sc === ',' || sc === '{' || sc === '}' || sc === ';')) {
          break;
        }
        sufEnd++;
      }

      const rawPrefix = out.slice(segStartOut);
      const leadingWsMatch = rawPrefix.match(/^(\s*)/);
      const leadingWs = leadingWsMatch ? leadingWsMatch[1] : '';
      const prefix = rawPrefix.slice(leadingWs.length);
      const rawSuffix = src.slice(closeIdx + 1, sufEnd);
      const suffix = rawSuffix.trimEnd();
      const trailingWs = rawSuffix.slice(suffix.length);

      const combined = expanded.map((part) => `${prefix}${part}${suffix}`).join(', ');
      out = out.slice(0, segStartOut) + leadingWs + combined + trailingWs;
      i = sufEnd;
      continue;
    }

    if (ch === '(') parenDepth++;
    else if (ch === ')' && parenDepth > 0) parenDepth--;

    out += ch;
    i++;

    if (parenDepth === 0 && (ch === '{' || ch === '}' || ch === ';' || ch === ',')) {
      segStartOut = out.length;
    }
  }

  return out;
}

/**
 * Rewrite Angular `:host`, `:host(...)`, `:host-context(...)`, and `::ng-deep` to standard
 * light-DOM selectors using the component's real selector from `@Component({ selector })`.
 * @param {string} src
 * @param {string} hostSelector
 */
export function rewriteAngularHostSelectors(src, hostSelector) {
  const safeHostSelector = assertSafeSelector(hostSelector, 'host selector');
  let out = src;
  const hosts = splitTopLevelCommas(safeHostSelector)
    .map((h) => h.trim())
    .filter(Boolean);
  const hostList = hosts.length > 0 ? hosts : [safeHostSelector];

  // Strip `::ng-deep`
  out = out.replace(/::ng-deep\s*/g, '');

  // `:host-context(sel1, sel2)` -> `sel1 <host>, sel2 <host>` (balanced parens + comma distribution)
  out = expandBalancedHostPseudo(out, ':host-context(', (innerParts) => {
    /** @type {string[]} */
    const combos = [];
    for (const part of innerParts) {
      for (const h of hostList) {
        combos.push(`${part} ${h}`);
      }
    }
    return combos;
  });

  // `:host(sel1, sel2)` -> `<host>sel1, <host>sel2` (balanced parens + comma distribution)
  out = expandBalancedHostPseudo(out, ':host(', (innerParts) => {
    /** @type {string[]} */
    const combos = [];
    for (const h of hostList) {
      for (const part of innerParts) {
        combos.push(`${h}${part}`);
      }
    }
    return combos;
  });

  // Bare `:host` -> `<hostSelector>` (distribute across enclosing segment when hostSelector has commas)
  if (hostList.length === 1) {
    out = out.replace(/:host(?![a-zA-Z0-9_-])/g, () => hostList[0]);
  } else {
    out = expandBalancedHostPseudo(out, ':host', () => hostList);
  }
  return out;
}

/**
 * Collapse doubled ancestor classes produced by upstream Sass `&` double-qualification
 * (e.g. `.rc-datepicker-open.rc-datepicker-success .rc-datepicker-success .rc-datepicker-trigger`
 * -> `.rc-datepicker-open.rc-datepicker-success .rc-datepicker-trigger`).
 * @param {string} css
 */
export function dedupeCompoundAncestorSelectors(css) {
  return css.replace(/(\.[a-zA-Z0-9_-]+\.([a-zA-Z0-9_-]+))\s+\.\2(?=\s|$|,|\{|:)/g, '$1');
}

/**
 * Normalize compiled CSS selectors, custom properties, keyframes, attribute directives,
 * and cascade layers from upstream `rc-*` syntax into Nulweld Components (`nc-*`) syntax.
 * @param {string} css
 * @returns {string}
 */
export function rewriteRcCssToNc(css) {
  return css
    .replace(/@layer\s+([^;{\n]+)/g, (match) => match.replace(/\brc\./g, 'nc.'))
    .replace(/\[rc([A-Z][a-zA-Z0-9]*)\b/g, '[nc$1')
    .replace(/--rcb-/g, '--ncb-')
    .replace(/--rc-/g, '--nc-')
    .replace(/(?<![a-zA-Z0-9_-])rc-(?=[a-z0-9])/g, 'nc-');
}

/**
 * Preprocess an upstream theme SCSS file into pure standalone SCSS ready for
 * `packages/cli/scss-compiler.mjs`.
 * @param {string} rawSource
 * @param {string} hostSelector
 */
export function preprocessThemeScss(rawSource, hostSelector) {
  let s = stripSassComments(rawSource);

  // Strip theme/sass-builtin `@use` statements (expanded directly below)
  s = s.replace(/@use\s+['"](?:sass:[^'"]+|\.\.\/styles\/theming[^'"]*|theming\/[^'"]+)['"][^;]*;/g, '');

  // Expand `#{rc-theme('key')}` and `rc-theme('key')` -> `var(--key)`
  s = s.replace(/#\{\s*rc-theme\(\s*['"]([^'"]+)['"]\s*\)\s*\}/g, 'var(--$1)');
  s = s.replace(/rc-theme\(\s*['"]([^'"]+)['"]\s*\)/g, 'var(--$1)');

  // Expand `@include rc-component-animation(...)`
  s = expandComponentAnimations(s);

  // Unwrap `@include rc-install-component()` and `@include rc-for-theme()`
  s = expandThemeBlockMixins(s);

  // Rewrite Angular `:host` / `::ng-deep` to the real component host selector
  s = rewriteAngularHostSelectors(s, hostSelector);

  // Drop upstream `will-change: transform` hints. A permanent `will-change: transform` makes the
  // element the containing block for `position: fixed` descendants, so the zero-CDK fixed overlays
  // (select/menu/datepicker panels, tooltips) rendered inside it were positioned against that
  // element and clipped by its `overflow: hidden` instead of the viewport.
  s = s.replace(/^[ \t]*will-change:\s*transform;[ \t]*\r?\n/gm, '');

  return s;
}

/**
 * Generate the minimal zero-CDK overlay & light-DOM host bridge stylesheet.
 * Contains ZERO hand-written component look-and-feel — strictly custom-element display
 * defaults, native `<dialog>` top-layer `::backdrop`, zero-CDK overlay anchoring
 * (toast stack, select panel, menu panel, tooltip bubble), and layout shell helpers
 * driven 100% by compiled Nulweld `var(--*)` design tokens.
 */
function generateBridgeCss() {
  return `/* =============================================================================
 * @nulweld/styles — Light-DOM & Zero-CDK Overlay Bridge
 * =============================================================================
 * Generated by sync-styles.mjs.
 * Provides ONLY what Angular's runtime / @angular/cdk/overlay normally handles:
 *   1. Custom element host display defaults
 *   2. Native <dialog> modal top-layer host + ::backdrop
 *   3. Zero-CDK overlay positioning for Toast, Select, Menu, and Tooltip
 *   4. Minimal layout shell & convenience slot helpers driven 100% by var(--*)
 * ============================================================================= */

${LAYER_HEADER}

@layer nc.components {
  /* ── Custom element host display defaults ─────────────────────────────── */
  nc-layout {
    display: flex;
    flex-direction: column;
    height: 100dvh;
    overflow: hidden;
    background: var(--background-basic-color-2);
    color: var(--text-basic-color);
  }

  nc-layout.nc-layout-embedded {
    height: 100%;
    min-height: 0;
  }

  nc-navbar,
  nc-card,
  nc-alert,
  nc-tabs,
  nc-accordion,
  nc-accordion-item,
  nc-slider,
  nc-progress-bar,
  nc-paginator,
  nc-table,
  nc-sidenav-container,
  nc-sidenav-content,
  nc-dialog-container,
  nc-toast,
  nc-tree,
  nc-file-upload,
  nc-autocomplete,
  nc-virtual-scroll-viewport,
  nc-infinite-scroll,
  nc-breadcrumb,
  nc-stepper,
  nc-divider,
  nc-empty-state {
    display: block;
  }

  nc-badge,
  nc-chip,
  nc-toggle,
  nc-checkbox,
  nc-radio-button,
  nc-spinner,
  nc-datepicker,
  nc-avatar,
  nc-avatar-group,
  nc-skeleton,
  nc-popover {
    display: inline-block;
  }

  nc-radio-group {
    display: flex;
    flex-direction: column;
  }

  /* ── Layout shell slots (nc-layout + nc-sidenav-container) ────────────── */
  .nc-layout-body {
    flex: 1 1 auto;
    min-height: 0;
  }

  .nc-layout-body .nc-sidenav.nc-sidenav-mode-side {
    z-index: 10;
  }

  .nc-layout-sidebar-inner {
    display: flex;
    flex-direction: column;
    gap: var(--spacing-xs);
    padding: var(--spacing-md);
  }

  .nc-layout-main {
    flex: 1 1 auto;
    min-width: 0;
    padding: var(--spacing-lg);
    overflow-y: auto;
  }

  .nc-layout-content {
    width: 100%;
    max-width: 1280px;
    margin: 0 auto;
  }

  .nc-nav-link {
    display: flex;
    align-items: center;
    gap: var(--spacing-sm);
    padding: 0.5625rem 0.75rem;
    border-radius: var(--border-radius);
    color: var(--text-basic-color);
    font-size: var(--font-size-sm);
    font-weight: var(--font-weight-medium);
    text-decoration: none;
  }

  .nc-nav-link:hover {
    background: var(--background-basic-color-3);
    color: var(--text-basic-color);
    text-decoration: none;
  }

  .nc-nav-link.nc-nav-link-active,
  .nc-nav-link.active,
  .nc-nav-link[aria-current='page'] {
    background: var(--color-primary-transparent-default);
    color: var(--color-primary-default);
    font-weight: var(--font-weight-semibold);
  }

  @media (max-width: 768px) {
    nc-layout:not(.nc-layout-embedded) {
      height: auto;
      min-height: 100dvh;
      overflow: visible;
    }

    .nc-layout-body.nc-sidenav-container {
      flex-direction: column;
    }

    .nc-layout-body .nc-sidenav.nc-sidenav-mode-side.nc-sidenav-open {
      width: 100%;
      border-right: none;
      border-bottom: 1px solid var(--sidenav-border-color);
    }

    .nc-layout-body .nc-sidenav.nc-sidenav-mode-side:not(.nc-sidenav-open) {
      width: 0;
      max-height: 0;
      border: none;
      overflow: hidden;
    }

    .nc-layout-body .nc-sidenav-inner {
      width: 100%;
    }

    .nc-layout-sidebar-inner {
      flex-direction: row;
      flex-wrap: wrap;
      padding: var(--spacing-sm) var(--spacing-md);
    }

    .nc-layout-main {
      padding: var(--spacing-md);
    }
  }

  /* ── Warning & dark-theme button contrast (WCAG AA >= 4.5:1 across all states) ──── */
  [ncButton].nc-button-warning,
  [ncButton].nc-button-warning.nc-button-filled {
    --ncb-text-on: var(--color-basic-1100);
  }

  .nc-theme-dark [ncButton],
  .nc-theme-dark [ncButton].nc-button-primary,
  .nc-theme-dark [ncButton].nc-button-success,
  .nc-theme-dark [ncButton].nc-button-warning,
  .nc-theme-dark [ncButton].nc-button-danger,
  .nc-theme-dark [ncButton].nc-button-info {
    --ncb-text-on: var(--color-basic-1100);
  }

  .nc-theme-dark [ncButton].nc-button-secondary {
    --ncb-color: var(--color-basic-700);
    --ncb-color-hover: var(--color-basic-800);
    --ncb-color-active: var(--color-basic-900);
    --ncb-text-on: var(--color-control);
  }

  .nc-theme-dark [ncButton].nc-button-outline.nc-button-secondary,
  .nc-theme-dark [ncButton].nc-button-ghost.nc-button-secondary {
    color: var(--color-basic-300);
  }

  .nc-theme-dark [ncButton].nc-button-outline.nc-button-secondary {
    border-color: var(--border-basic-color-2);
  }

  .nc-theme-dark [ncButton].nc-button-outline.nc-button-danger,
  .nc-theme-dark [ncButton].nc-button-ghost.nc-button-danger {
    color: var(--color-danger-300);
  }

  .nc-theme-dark [ncButton].nc-button-ghost.nc-button-primary:hover:not(:disabled):not([aria-disabled='true']):not(:active),
  .nc-theme-dark [ncButton].nc-button-ghost.nc-button-primary:focus-visible:not(:active) {
    color: var(--color-primary-300);
  }

  .nc-theme-dark [ncButton].nc-button-ghost.nc-button-success:hover:not(:disabled):not([aria-disabled='true']):not(:active),
  .nc-theme-dark [ncButton].nc-button-ghost.nc-button-success:focus-visible:not(:active) {
    color: var(--color-success-300);
  }

  .nc-theme-dark [ncButton].nc-button-ghost.nc-button-danger:hover:not(:disabled):not([aria-disabled='true']):not(:active),
  .nc-theme-dark [ncButton].nc-button-ghost.nc-button-danger:focus-visible:not(:active) {
    color: var(--color-danger-300);
  }

  .nc-theme-dark [ncButton].nc-button-ghost.nc-button-info:hover:not(:disabled):not([aria-disabled='true']):not(:active),
  .nc-theme-dark [ncButton].nc-button-ghost.nc-button-info:focus-visible:not(:active) {
    color: var(--color-info-300);
  }

  .nc-theme-dark [ncButton].nc-button-outline.nc-button-secondary:hover:not(:disabled):not([aria-disabled='true']),
  .nc-theme-dark [ncButton].nc-button-outline.nc-button-secondary:active:not(:disabled):not([aria-disabled='true']),
  .nc-theme-dark [ncButton].nc-button-ghost.nc-button-secondary:active:not(:disabled):not([aria-disabled='true']) {
    color: var(--color-control);
  }

  .nc-theme-dark [ncButton].nc-button-outline.nc-button-danger:hover:not(:disabled):not([aria-disabled='true']),
  .nc-theme-dark [ncButton].nc-button-outline.nc-button-danger:active:not(:disabled):not([aria-disabled='true']),
  .nc-theme-dark [ncButton].nc-button-ghost.nc-button-danger:active:not(:disabled):not([aria-disabled='true']) {
    color: var(--color-basic-1100);
  }

  /* ── Navbar ghost button contrast (.nc-button-ghost alignment) ────────── */
  .nc-navbar.nc-navbar-color-default [ncButton].nc-button-ghost {
    color: var(--navbar-default-text-color);
  }

  .nc-navbar.nc-navbar-color-primary [ncButton].nc-button-ghost {
    color: var(--navbar-primary-text-color);
  }

  .nc-navbar.nc-navbar-color-primary [ncButton].nc-button-ghost:hover:not(:disabled):not([aria-disabled='true']),
  .nc-navbar.nc-navbar-color-primary [ncButton].nc-button-ghost:active:not(:disabled):not([aria-disabled='true']) {
    background: var(--navbar-primary-btn-hover-background);
    color: var(--navbar-primary-text-color);
  }

  .nc-theme-dark .nc-navbar.nc-navbar-color-primary,
  .nc-theme-dark .nc-navbar.nc-navbar-color-primary [ncButton].nc-button-ghost,
  .nc-theme-dark .nc-navbar.nc-navbar-color-primary [ncButton].nc-button-ghost:hover:not(:disabled):not([aria-disabled='true']),
  .nc-theme-dark .nc-navbar.nc-navbar-color-primary [ncButton].nc-button-ghost:active:not(:disabled):not([aria-disabled='true']) {
    color: var(--color-basic-1100);
  }

  /* ── Card convenience slots & overlay escape ──────────────────────────── */
  .nc-card {
    overflow: visible;
  }
  .nc-card-header {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: var(--spacing-md);
    padding-bottom: var(--spacing-md);
    margin-bottom: var(--spacing-md);
    border-bottom: 1px solid var(--card-border-color);
  }

  .nc-card-header-text {
    display: flex;
    flex-direction: column;
    gap: var(--spacing-xs);
    min-width: 0;
  }

  .nc-card-title {
    margin: 0;
    font-size: var(--card-header-font-size);
    font-weight: var(--card-header-font-weight);
    color: var(--card-text-color);
    line-height: 1.3;
  }

  .nc-card-subtitle {
    margin: 0;
    font-size: var(--font-size-sm);
    color: var(--text-hint-color);
    line-height: 1.4;
  }

  .nc-card-header-actions {
    display: flex;
    align-items: center;
    gap: var(--spacing-sm);
    flex-shrink: 0;
  }

  .nc-card-footer {
    display: flex;
    align-items: center;
    justify-content: flex-end;
    gap: var(--spacing-sm);
    padding-top: var(--spacing-md);
    margin-top: var(--spacing-md);
    border-top: 1px solid var(--card-border-color);
  }

  .nc-card-status-primary {
    border-top: 3px solid var(--color-primary-default);
  }
  .nc-card-status-success {
    border-top: 3px solid var(--color-success-default);
  }
  .nc-card-status-warning {
    border-top: 3px solid var(--color-warning-default);
  }
  .nc-card-status-danger {
    border-top: 3px solid var(--color-danger-default);
  }
  .nc-card-status-info {
    border-top: 3px solid var(--color-info-default);
  }

  /* ── Badge extra semantic / outline modifiers ─────────────────────────── */
  .nc-badge-info {
    background: var(--color-info-default);
    color: var(--color-control);
  }
  .nc-badge-secondary {
    background: var(--color-basic-700);
    color: var(--color-control);
  }
  .nc-badge-warning:not(.nc-badge-outline) {
    color: var(--color-basic-1100);
  }
  .nc-theme-dark .nc-badge-primary:not(.nc-badge-outline),
  .nc-theme-dark .nc-badge-success:not(.nc-badge-outline),
  .nc-theme-dark .nc-badge-warning:not(.nc-badge-outline),
  .nc-theme-dark .nc-badge-danger:not(.nc-badge-outline),
  .nc-theme-dark .nc-badge-info:not(.nc-badge-outline) {
    color: var(--color-basic-1100);
  }
  .nc-theme-dark .nc-chip-selected {
    color: var(--color-basic-1100);
  }
  .nc-theme-dark .nc-file-upload-item-error-msg {
    color: var(--color-danger-300);
  }
  :where(.nc-theme-dark) .nc-datepicker-day-selected,
  :where(.nc-theme-dark) .nc-datepicker-cell-active {
    color: var(--color-basic-1100) !important;
  }
  :where(.nc-theme-dark) .nc-checkbox.nc-checkbox-checked .nc-checkbox-box,
  :where(.nc-theme-dark) .nc-checkbox.nc-checkbox-indeterminate .nc-checkbox-box {
    color: var(--color-basic-1100);
  }
  :where(.nc-theme-dark) .nc-radio-button-checked .nc-radio-button-dot,
  :where(.nc-theme-dark) .nc-toggle-checked .nc-toggle-thumb {
    background: var(--color-basic-1100);
  }
  .nc-badge-outline {
    background: transparent;
    border: 1px solid currentColor;
  }
  .nc-badge-outline.nc-badge-default {
    color: var(--text-basic-color);
    border-color: var(--border-basic-color-2);
  }
  .nc-badge-outline.nc-badge-primary {
    color: var(--color-primary-default);
  }
  .nc-badge-outline.nc-badge-success {
    color: var(--color-success-default);
  }
  .nc-badge-outline.nc-badge-warning {
    color: var(--color-warning-700);
  }
  .nc-badge-outline.nc-badge-danger {
    color: var(--color-danger-default);
  }
  .nc-badge-outline.nc-badge-info {
    color: var(--color-info-700);
  }

  /* ── Progress bar linear size modifiers ───────────────────────────────── */
  .nc-progress-bar-sm .nc-progress-bar-track {
    height: 0.25rem;
  }
  .nc-progress-bar-md .nc-progress-bar-track {
    height: var(--progress-bar-height);
  }
  .nc-progress-bar-lg .nc-progress-bar-track {
    height: 0.75rem;
  }
  .nc-badge-outline.nc-badge-secondary {
    color: var(--text-hint-color);
  }
  .nc-theme-dark .nc-badge-outline.nc-badge-primary {
    color: var(--color-primary-300);
  }
  .nc-theme-dark .nc-badge-outline.nc-badge-success {
    color: var(--color-success-300);
  }
  .nc-theme-dark .nc-badge-outline.nc-badge-warning {
    color: var(--color-warning-300);
  }
  .nc-theme-dark .nc-badge-outline.nc-badge-danger {
    color: var(--color-danger-300);
  }
  .nc-theme-dark .nc-badge-outline.nc-badge-info {
    color: var(--color-info-300);
  }
  .nc-theme-dark .nc-badge-outline.nc-badge-secondary {
    color: var(--color-basic-400);
  }

  /* ── Table wrapper, sticky headers, sortable button, alignment & clickable rows ── */
  .nc-table-wrapper {
    width: 100%;
    overflow-x: auto;
  }
  .nc-table-wrapper.nc-table-sticky-header {
    overflow: auto;
  }
  .nc-table-wrapper.nc-table-sticky-header .nc-table {
    overflow: visible;
  }
  .nc-table-sticky,
  .nc-table-wrapper.nc-table-sticky-header thead th.nc-header-cell {
    position: sticky;
    top: 0;
    z-index: 2;
    background: var(--table-header-background);
  }
  .nc-sort-header-btn {
    appearance: none;
    background: transparent;
    border: none;
    padding: 0;
    margin: 0;
    color: inherit;
    font: inherit;
    letter-spacing: inherit;
    text-transform: inherit;
    text-align: inherit;
    cursor: pointer;
  }
  .nc-sort-header-btn:focus-visible {
    outline: 2px solid var(--table-sort-active-color);
    outline-offset: 2px;
    border-radius: 2px;
  }
  .nc-align-right {
    text-align: right;
  }
  .nc-align-center {
    text-align: center;
  }
  .nc-row-clickable {
    cursor: pointer;
  }
  .nc-row-clickable:focus-visible {
    outline: var(--focus-ring-width) solid var(--focus-ring-color);
    outline-offset: -2px;
  }

  /* ── Native <dialog> host wrapping <nc-dialog-container class="nc-dialog"> ─ */
  dialog.nc-dialog-native {
    padding: 0;
    border: none;
    background: transparent;
    color: inherit;
    overflow: visible;
    max-width: calc(100vw - 2rem);
    max-height: 90dvh;
    margin: auto;
  }

  dialog.nc-dialog-native::backdrop {
    background: var(--dialog-overlay-backdrop-color);
    backdrop-filter: blur(2px);
  }

  dialog.nc-dialog-native.nc-dialog-sm .nc-dialog {
    width: min(calc(100vw - 2rem), 26rem);
  }
  dialog.nc-dialog-native.nc-dialog-md .nc-dialog {
    width: min(calc(100vw - 2rem), 36rem);
  }
  dialog.nc-dialog-native.nc-dialog-lg .nc-dialog {
    width: min(calc(100vw - 2rem), 52rem);
  }
  dialog.nc-dialog-native.nc-dialog-xl .nc-dialog {
    width: min(calc(100vw - 2rem), 68rem);
  }

  /* ── Zero-CDK Overlay positioning for Toast stack ─────────────────────── */
  nc-toast-container.nc-toast-container {
    position: fixed;
    z-index: 1100;
    top: var(--spacing-md);
    right: var(--spacing-md);
    max-width: calc(100vw - 2rem);
  }

  nc-toast-container.nc-toast-container-top-left {
    left: var(--spacing-md);
    right: auto;
  }

  nc-toast-container.nc-toast-container-top-center {
    left: 50%;
    right: auto;
    transform: translateX(-50%);
  }

  nc-toast-container.nc-toast-container-bottom-right {
    top: auto;
    bottom: var(--spacing-md);
  }

  nc-toast-container.nc-toast-container-bottom-left {
    top: auto;
    bottom: var(--spacing-md);
    left: var(--spacing-md);
    right: auto;
  }

  nc-toast-container.nc-toast-container-bottom-center {
    top: auto;
    bottom: var(--spacing-md);
    left: 50%;
    right: auto;
    transform: translateX(-50%);
  }

  /* ── Zero-CDK Overlay positioning for Select, Autocomplete, Datepicker, Menu, Tooltip ── */
  .nc-autocomplete.nc-autocomplete-loading input.nc-input {
    padding-left: 2rem;
  }

  .nc-select-host {
    position: relative;
    display: block;
    width: 100%;
  }

  .nc-select-overlay-panel {
    position: absolute;
    top: calc(100% + 4px);
    left: 0;
    right: 0;
    z-index: 500;
  }

  .nc-datepicker-overlay-panel {
    position: absolute;
    top: calc(100% + 4px);
    left: 0;
    z-index: 500;
  }

  .nc-menu-host {
    position: relative;
    display: inline-flex;
  }

  .nc-menu-trigger-btn {
    appearance: none;
    display: inline-flex;
    align-items: center;
    gap: var(--spacing-xs);
    padding: var(--spacing-xs) var(--spacing-sm);
    background: var(--background-basic-color-1);
    color: var(--text-basic-color);
    border: 1px solid var(--border-basic-color);
    border-radius: var(--border-radius);
    font: inherit;
    line-height: inherit;
    cursor: pointer;
  }

  .nc-menu-item-btn:focus-visible {
    outline: var(--focus-ring-width) solid var(--focus-ring-color);
    outline-offset: -2px;
  }

  .nc-menu-trigger-btn:hover:not(:disabled) {
    background: var(--background-basic-color-2);
  }

  .nc-menu-trigger-btn:focus-visible {
    outline: var(--focus-ring-width) solid var(--focus-ring-color);
    outline-offset: var(--focus-ring-offset);
  }

  .nc-menu-trigger-btn:disabled {
    opacity: 0.55;
    cursor: not-allowed;
  }

  .nc-menu-overlay {
    position: absolute;
    top: calc(100% + 4px);
    left: 0;
    min-width: 12rem;
    z-index: 500;
  }

  .nc-menu-overlay-end {
    left: auto;
    right: 0;
  }

  .nc-select-overlay-panel.nc-overlay-fixed,
  .nc-datepicker-overlay-panel.nc-overlay-fixed,
  .nc-menu-overlay.nc-overlay-fixed {
    position: fixed;
    right: auto;
    z-index: 1200;
  }

  /* ── Datepicker editable input focus ring & Tree focus-visible row ring ─ */
  .nc-datepicker:not(.nc-datepicker-disabled) .nc-datepicker-trigger:focus-within,
  .nc-datepicker:not(.nc-datepicker-disabled) .nc-datepicker-trigger:has(.nc-datepicker-trigger-input:focus-visible) {
    border-color: var(--datepicker-focus-border-color);
    box-shadow: var(--datepicker-focus-shadow);
  }

  .nc-datepicker-success:not(.nc-datepicker-disabled) .nc-datepicker-trigger:focus-within,
  .nc-datepicker-success:not(.nc-datepicker-disabled) .nc-datepicker-trigger:has(.nc-datepicker-trigger-input:focus-visible) {
    border-color: var(--datepicker-success-border-color);
    box-shadow: var(--datepicker-success-focus-shadow);
  }

  .nc-datepicker-warning:not(.nc-datepicker-disabled) .nc-datepicker-trigger:focus-within,
  .nc-datepicker-warning:not(.nc-datepicker-disabled) .nc-datepicker-trigger:has(.nc-datepicker-trigger-input:focus-visible) {
    border-color: var(--datepicker-warning-border-color);
    box-shadow: var(--datepicker-warning-focus-shadow);
  }

  .nc-datepicker-danger:not(.nc-datepicker-disabled) .nc-datepicker-trigger:focus-within,
  .nc-datepicker-danger:not(.nc-datepicker-disabled) .nc-datepicker-trigger:has(.nc-datepicker-trigger-input:focus-visible) {
    border-color: var(--datepicker-danger-border-color);
    box-shadow: var(--datepicker-danger-focus-shadow);
  }

  .nc-tree-node:focus-visible {
    outline: none;
  }

  .nc-tree-node:focus-visible > .nc-tree-node-row {
    outline: var(--focus-ring-width) solid var(--tree-focus-color);
    outline-offset: -1px;
  }

  /* ── Virtual scroll viewport positioning helpers ──────────────────────── */
  .nc-virtual-scroll-spacer {
    position: relative;
    width: 100%;
  }

  .nc-virtual-scroll-content {
    position: absolute;
    top: 0;
    left: 0;
    right: 0;
  }

  .nc-tooltip-host {
    position: relative;
    display: inline-flex;
    align-items: center;
  }

  .nc-tooltip-overlay {
    position: absolute;
    display: block;
    width: max-content;
    max-width: var(--tooltip-max-width);
    z-index: 600;
    white-space: normal;
    pointer-events: none;
  }

  .nc-tooltip-overlay-top {
    bottom: calc(100% + 6px);
    left: 50%;
    transform: translateX(-50%);
  }

  .nc-tooltip-overlay-bottom {
    top: calc(100% + 6px);
    left: 50%;
    transform: translateX(-50%);
  }

  .nc-tooltip-overlay-left {
    right: calc(100% + 6px);
    top: 50%;
    transform: translateY(-50%);
  }

  .nc-tooltip-overlay-right {
    left: calc(100% + 6px);
    top: 50%;
    transform: translateY(-50%);
  }

  /* =========================================================================
   * Nulweld-Native Components (Nc* — nc-*) driven 100% by Fluent tokens
   * ========================================================================= */

  /* ── NcDrawer (native <dialog> slide-over side sheet) ─────────────────── */
  dialog.nc-drawer-native {
    padding: 0;
    border: none;
    background: transparent;
    color: var(--text-basic-color);
    margin: 0;
    max-width: 100%;
    max-height: 100dvh;
    overflow: visible;
    position: fixed;
  }

  dialog.nc-drawer-native::backdrop {
    background: var(--dialog-overlay-backdrop-color);
    backdrop-filter: blur(2px);
  }

  dialog.nc-drawer-native.nc-drawer-right {
    inset: 0 0 0 auto;
    height: 100dvh;
  }

  dialog.nc-drawer-native.nc-drawer-left {
    inset: 0 auto 0 0;
    height: 100dvh;
  }

  dialog.nc-drawer-native.nc-drawer-right.nc-drawer-sm,
  dialog.nc-drawer-native.nc-drawer-left.nc-drawer-sm {
    width: min(100%, 20rem);
  }

  dialog.nc-drawer-native.nc-drawer-right.nc-drawer-md,
  dialog.nc-drawer-native.nc-drawer-left.nc-drawer-md {
    width: min(100%, 28rem);
  }

  dialog.nc-drawer-native.nc-drawer-right.nc-drawer-lg,
  dialog.nc-drawer-native.nc-drawer-left.nc-drawer-lg {
    width: min(100%, 40rem);
  }

  dialog.nc-drawer-native.nc-drawer-right.nc-drawer-full,
  dialog.nc-drawer-native.nc-drawer-left.nc-drawer-full {
    width: 100%;
  }

  dialog.nc-drawer-native.nc-drawer-top {
    inset: 0 0 auto 0;
    width: 100%;
  }

  dialog.nc-drawer-native.nc-drawer-bottom {
    inset: auto 0 0 0;
    width: 100%;
  }

  dialog.nc-drawer-native.nc-drawer-top.nc-drawer-full,
  dialog.nc-drawer-native.nc-drawer-bottom.nc-drawer-full {
    inset: 0;
    width: 100%;
    height: 100dvh;
  }

  .nc-drawer-panel {
    display: flex;
    flex-direction: column;
    background: var(--background-basic-color-1);
    color: var(--text-basic-color);
    box-shadow: var(--shadow-lg);
    box-sizing: border-box;
    outline: none;
    height: 100%;
    width: 100%;
  }

  dialog.nc-drawer-right .nc-drawer-panel {
    border-left: 1px solid var(--border-basic-color);
  }
  dialog.nc-drawer-left .nc-drawer-panel {
    border-right: 1px solid var(--border-basic-color);
  }
  dialog.nc-drawer-top .nc-drawer-panel {
    border-bottom: 1px solid var(--border-basic-color);
  }
  dialog.nc-drawer-bottom .nc-drawer-panel {
    border-top: 1px solid var(--border-basic-color);
  }

  dialog.nc-drawer-top.nc-drawer-sm .nc-drawer-panel,
  dialog.nc-drawer-bottom.nc-drawer-sm .nc-drawer-panel {
    max-height: min(100dvh, 14rem);
  }
  dialog.nc-drawer-top.nc-drawer-md .nc-drawer-panel,
  dialog.nc-drawer-bottom.nc-drawer-md .nc-drawer-panel {
    max-height: min(100dvh, 22rem);
  }
  dialog.nc-drawer-top.nc-drawer-lg .nc-drawer-panel,
  dialog.nc-drawer-bottom.nc-drawer-lg .nc-drawer-panel {
    max-height: min(100dvh, 34rem);
  }
  dialog.nc-drawer-top.nc-drawer-full .nc-drawer-panel,
  dialog.nc-drawer-bottom.nc-drawer-full .nc-drawer-panel {
    height: 100dvh;
    max-height: 100dvh;
  }

  .nc-drawer-header {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: var(--spacing-md);
    padding: var(--spacing-md) var(--spacing-lg);
    border-bottom: 1px solid var(--border-basic-color);
    flex-shrink: 0;
  }

  .nc-drawer-header-text {
    display: flex;
    flex-direction: column;
    gap: var(--spacing-xs);
    min-width: 0;
  }

  .nc-drawer-title {
    margin: 0;
    font-size: var(--font-size-lg);
    font-weight: var(--font-weight-semibold);
    color: var(--text-basic-color);
    line-height: var(--line-height-sm);
  }

  .nc-drawer-subtitle {
    margin: 0;
    font-size: var(--font-size-xs);
    color: var(--text-hint-color);
    line-height: var(--line-height-md);
  }

  .nc-drawer-close-btn {
    appearance: none;
    background: transparent;
    border: none;
    color: var(--dialog-close-color);
    width: 2rem;
    height: 2rem;
    border-radius: var(--border-radius);
    display: inline-flex;
    align-items: center;
    justify-content: center;
    cursor: pointer;
    flex-shrink: 0;
  }

  .nc-drawer-close-btn:hover {
    background: var(--dialog-close-hover-background);
    color: var(--dialog-close-hover-color);
  }

  .nc-drawer-close-btn:focus-visible {
    outline: var(--focus-ring-width) solid var(--focus-ring-color);
    outline-offset: var(--focus-ring-offset);
  }

  .nc-drawer-body {
    flex: 1 1 auto;
    overflow-y: auto;
    padding: var(--spacing-lg);
    font-size: var(--font-size-sm);
    line-height: var(--line-height-md);
  }

  .nc-drawer-footer {
    display: flex;
    align-items: center;
    justify-content: flex-end;
    gap: var(--spacing-sm);
    padding: var(--spacing-md) var(--spacing-lg);
    border-top: 1px solid var(--border-basic-color);
    background: var(--background-basic-color-2);
    flex-shrink: 0;
  }

  /* ── NcBreadcrumb ─────────────────────────────────────────────────────── */
  .nc-breadcrumb-list {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: var(--spacing-xs);
    list-style: none;
    margin: 0;
    padding: 0;
    font-family: var(--font-family-primary);
    font-size: var(--font-size-sm);
    line-height: var(--line-height-md);
  }

  .nc-breadcrumb-item {
    display: inline-flex;
    align-items: center;
    gap: var(--spacing-xs);
    min-width: 0;
  }

  .nc-breadcrumb-link {
    display: inline-flex;
    align-items: center;
    gap: 0.3rem;
    color: var(--text-hint-color);
    text-decoration: none;
    padding: 0.15rem 0.3rem;
    border-radius: var(--border-radius);
  }

  .nc-breadcrumb-link:hover {
    color: var(--color-primary-default);
    background: var(--color-primary-transparent-default);
    text-decoration: none;
  }

  .nc-breadcrumb-link:focus-visible,
  .nc-breadcrumb-ellipsis:focus-visible {
    outline: var(--focus-ring-width) solid var(--focus-ring-color);
    outline-offset: var(--focus-ring-offset);
  }

  .nc-breadcrumb-current {
    display: inline-flex;
    align-items: center;
    gap: 0.3rem;
    color: var(--text-basic-color);
    font-weight: var(--font-weight-semibold);
    padding: 0.15rem 0.3rem;
  }

  .nc-breadcrumb-disabled {
    display: inline-flex;
    align-items: center;
    gap: 0.3rem;
    color: var(--text-disabled-color);
    padding: 0.15rem 0.3rem;
    cursor: not-allowed;
  }

  .nc-breadcrumb-separator {
    color: var(--text-hint-color);
    user-select: none;
    display: inline-flex;
    align-items: center;
    font-size: var(--font-size-xs);
  }

  .nc-breadcrumb-ellipsis {
    appearance: none;
    background: var(--background-basic-color-3);
    border: 1px solid var(--border-basic-color);
    border-radius: var(--border-radius);
    color: var(--text-hint-color);
    font: inherit;
    font-size: var(--font-size-xs);
    padding: 0.1rem 0.45rem;
    cursor: pointer;
  }

  .nc-breadcrumb-ellipsis:hover {
    background: var(--color-primary-transparent-default);
    color: var(--color-primary-default);
    border-color: var(--color-primary-default);
  }

  /* ── NcPopover ────────────────────────────────────────────────────────── */
  .nc-popover-host {
    position: relative;
    display: inline-flex;
    align-items: center;
  }

  .nc-popover-panel {
    position: absolute;
    z-index: 650;
    min-width: 14rem;
    max-width: min(22rem, calc(100vw - 2rem));
    background: var(--background-basic-color-1);
    color: var(--text-basic-color);
    border: 1px solid var(--border-basic-color);
    border-radius: var(--radius-lg);
    box-shadow: var(--shadow-lg);
    box-sizing: border-box;
    outline: none;
  }

  .nc-popover-panel.nc-popover-fixed {
    position: fixed;
    z-index: 1200;
    right: auto;
  }

  .nc-popover-placement-bottom {
    top: calc(100% + 8px);
    left: 50%;
    transform: translateX(-50%);
  }

  .nc-popover-placement-top {
    bottom: calc(100% + 8px);
    left: 50%;
    transform: translateX(-50%);
  }

  .nc-popover-placement-left {
    right: calc(100% + 8px);
    top: 50%;
    transform: translateY(-50%);
  }

  .nc-popover-placement-right {
    left: calc(100% + 8px);
    top: 50%;
    transform: translateY(-50%);
  }

  .nc-popover-panel.nc-popover-fixed.nc-popover-placement-bottom,
  .nc-popover-panel.nc-popover-fixed.nc-popover-placement-top,
  .nc-popover-panel.nc-popover-fixed.nc-popover-placement-left,
  .nc-popover-panel.nc-popover-fixed.nc-popover-placement-right {
    transform: none;
  }

  .nc-popover-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--spacing-sm);
    padding: 0.6rem var(--spacing-md);
    border-bottom: 1px solid var(--border-basic-color-3);
    font-size: var(--font-size-sm);
    font-weight: var(--font-weight-semibold);
    color: var(--text-basic-color);
  }

  .nc-popover-body {
    padding: var(--spacing-md);
    font-size: var(--font-size-sm);
    line-height: var(--line-height-md);
    color: var(--text-basic-color);
  }

  /* ── NcSkeleton ───────────────────────────────────────────────────────── */
  @keyframes nc-skeleton-pulse {
    0%,
    100% {
      opacity: 1;
    }
    50% {
      opacity: 0.42;
    }
  }

  .nc-skeleton-block-host {
    display: block;
    width: 100%;
  }

  .nc-skeleton-group {
    display: flex;
    flex-direction: column;
    gap: var(--spacing-xs);
    width: 100%;
  }

  .nc-skeleton-block {
    display: block;
    background: var(--background-basic-color-3);
    border-radius: var(--border-radius);
    width: 100%;
    height: 1rem;
  }

  .nc-skeleton-text {
    height: 0.875rem;
    border-radius: var(--radius-sm);
  }

  .nc-skeleton-text-short {
    width: 68%;
  }

  .nc-skeleton-circle {
    width: 2.5rem;
    height: 2.5rem;
    border-radius: var(--radius-full);
    flex-shrink: 0;
  }

  .nc-skeleton-rect {
    height: 6rem;
    border-radius: var(--radius-lg);
  }

  .nc-skeleton-card {
    display: flex;
    flex-direction: column;
    gap: var(--spacing-sm);
    padding: var(--spacing-md);
    background: var(--background-basic-color-1);
    border: 1px solid var(--border-basic-color);
    border-radius: var(--radius-lg);
    width: 100%;
    box-sizing: border-box;
  }

  .nc-skeleton-card-head {
    display: flex;
    align-items: center;
    gap: var(--spacing-sm);
  }

  .nc-skeleton-card-meta {
    flex: 1 1 auto;
    display: flex;
    flex-direction: column;
    gap: var(--spacing-xs);
  }

  .nc-skeleton-animated {
    animation: nc-skeleton-pulse 1.5s var(--transition-timing) infinite;
  }

  @media (prefers-reduced-motion: reduce) {
    .nc-skeleton-animated {
      animation: none;
    }
  }

  /* ── NcAvatar & NcAvatarGroup ─────────────────────────────────────────── */
  .nc-avatar {
    position: relative;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    font-family: var(--font-family-primary);
    font-weight: var(--font-weight-semibold);
    user-select: none;
    vertical-align: middle;
    flex-shrink: 0;
    background: var(--background-basic-color-3);
    color: var(--text-basic-color);
    border: 1px solid var(--border-basic-color);
    box-sizing: border-box;
  }

  .nc-avatar-circle {
    border-radius: var(--radius-full);
  }
  .nc-avatar-rounded {
    border-radius: var(--radius-lg);
  }
  .nc-avatar-square {
    border-radius: var(--radius-sm);
  }

  .nc-avatar-xs {
    width: 1.5rem;
    height: 1.5rem;
    font-size: 0.65rem;
  }
  .nc-avatar-sm {
    width: 2rem;
    height: 2rem;
    font-size: var(--font-size-xs);
  }
  .nc-avatar-md {
    width: 2.5rem;
    height: 2.5rem;
    font-size: var(--font-size-sm);
  }
  .nc-avatar-lg {
    width: 3.25rem;
    height: 3.25rem;
    font-size: var(--font-size-md);
  }
  .nc-avatar-xl {
    width: 4.25rem;
    height: 4.25rem;
    font-size: var(--font-size-xl);
  }

  .nc-avatar-primary {
    background: var(--color-primary-default);
    color: var(--color-control);
    border-color: var(--color-primary-default);
  }
  .nc-avatar-success {
    background: var(--color-success-default);
    color: var(--color-control);
    border-color: var(--color-success-default);
  }
  .nc-avatar-warning {
    background: var(--color-warning-default);
    color: var(--color-basic-1100);
    border-color: var(--color-warning-default);
  }
  .nc-avatar-danger {
    background: var(--color-danger-default);
    color: var(--color-control);
    border-color: var(--color-danger-default);
  }
  .nc-avatar-info {
    background: var(--color-info-default);
    color: var(--color-basic-1100);
    border-color: var(--color-info-default);
  }

  .nc-theme-dark .nc-avatar-primary,
  .nc-theme-dark .nc-avatar-success,
  .nc-theme-dark .nc-avatar-danger,
  .nc-theme-dark .nc-avatar-info {
    color: var(--color-basic-1100);
  }

  .nc-avatar-img {
    width: 100%;
    height: 100%;
    object-fit: cover;
    border-radius: inherit;
    display: block;
  }

  .nc-avatar-clickable {
    cursor: pointer;
  }

  .nc-avatar-clickable:hover {
    transform: translateY(-1px);
    box-shadow: var(--shadow-sm);
  }

  .nc-avatar-clickable:focus-visible {
    outline: var(--focus-ring-width) solid var(--focus-ring-color);
    outline-offset: var(--focus-ring-offset);
  }

  .nc-avatar-presence {
    position: absolute;
    right: -1px;
    bottom: -1px;
    width: 0.65rem;
    height: 0.65rem;
    border-radius: var(--radius-full);
    border: 2px solid var(--background-basic-color-1);
    box-sizing: border-box;
  }

  .nc-avatar-xs .nc-avatar-presence,
  .nc-avatar-sm .nc-avatar-presence {
    width: 0.5rem;
    height: 0.5rem;
  }

  .nc-avatar-presence-online {
    background: var(--color-success-default);
  }
  .nc-avatar-presence-away {
    background: var(--color-warning-default);
  }
  .nc-avatar-presence-busy {
    background: var(--color-danger-default);
  }
  .nc-avatar-presence-offline {
    background: var(--color-basic-600);
  }

  .nc-avatar-group {
    display: inline-flex;
    align-items: center;
  }

  .nc-avatar-group > nc-avatar,
  .nc-avatar-group > .nc-avatar-overflow {
    margin-left: -0.55rem;
  }

  .nc-avatar-group > :first-child {
    margin-left: 0;
  }

  .nc-avatar-group .nc-avatar {
    box-shadow: 0 0 0 2px var(--background-basic-color-1);
  }

  .nc-avatar-overflow {
    background: var(--background-basic-color-3);
    color: var(--text-basic-color);
    border: 1px solid var(--border-basic-color-2);
    font-weight: var(--font-weight-bold);
  }

  /* ── NcStepper ────────────────────────────────────────────────────────── */
  .nc-stepper-list {
    display: flex;
    list-style: none;
    margin: 0;
    padding: 0;
    width: 100%;
    font-family: var(--font-family-primary);
  }

  .nc-stepper-horizontal .nc-stepper-list {
    flex-direction: row;
    align-items: flex-start;
    gap: var(--spacing-xs);
  }

  .nc-stepper-vertical .nc-stepper-list {
    flex-direction: column;
    gap: 0;
  }

  .nc-step {
    position: relative;
    display: flex;
    flex: 1 1 0;
    min-width: 0;
  }

  .nc-stepper-horizontal .nc-step {
    flex-direction: row;
    align-items: flex-start;
  }

  .nc-stepper-horizontal .nc-step:last-child {
    flex: 0 1 auto;
  }

  .nc-stepper-vertical .nc-step {
    flex-direction: column;
    flex: none;
    padding-bottom: var(--spacing-md);
  }

  .nc-stepper-vertical .nc-step:last-child {
    padding-bottom: 0;
  }

  .nc-step-trigger {
    appearance: none;
    background: transparent;
    border: none;
    padding: 0.15rem;
    margin: 0;
    display: inline-flex;
    align-items: flex-start;
    gap: var(--spacing-sm);
    text-align: left;
    color: inherit;
    font: inherit;
    border-radius: var(--border-radius);
  }

  .nc-step-clickable .nc-step-trigger {
    cursor: pointer;
  }

  .nc-step-clickable .nc-step-trigger:hover .nc-step-title {
    color: var(--color-primary-default);
  }

  .nc-step-trigger:focus-visible {
    outline: var(--focus-ring-width) solid var(--focus-ring-color);
    outline-offset: var(--focus-ring-offset);
  }

  .nc-step-disabled {
    opacity: 0.5;
  }

  .nc-step-disabled .nc-step-trigger {
    cursor: not-allowed;
  }

  .nc-step-indicator {
    width: 1.85rem;
    height: 1.85rem;
    border-radius: var(--radius-full);
    display: inline-flex;
    align-items: center;
    justify-content: center;
    font-size: var(--font-size-xs);
    font-weight: var(--font-weight-bold);
    flex-shrink: 0;
    border: 2px solid var(--border-basic-color-2);
    background: var(--background-basic-color-1);
    color: var(--text-hint-color);
    box-sizing: border-box;
  }

  .nc-step-active .nc-step-indicator {
    border-color: var(--color-primary-default);
    background: var(--color-primary-default);
    color: var(--color-control);
  }

  .nc-step-completed .nc-step-indicator {
    border-color: var(--color-success-default);
    background: var(--color-success-default);
    color: var(--color-control);
  }

  .nc-step-error .nc-step-indicator {
    border-color: var(--color-danger-default);
    background: var(--color-danger-default);
    color: var(--color-control);
  }

  .nc-theme-dark .nc-step-active .nc-step-indicator,
  .nc-theme-dark .nc-step-completed .nc-step-indicator,
  .nc-theme-dark .nc-step-error .nc-step-indicator {
    color: var(--color-basic-1100);
  }

  .nc-step-text {
    display: flex;
    flex-direction: column;
    gap: 0.1rem;
    min-width: 0;
  }

  .nc-step-title {
    font-size: var(--font-size-sm);
    font-weight: var(--font-weight-semibold);
    color: var(--text-basic-color);
    line-height: var(--line-height-sm);
  }

  .nc-step-pending .nc-step-title {
    color: var(--text-hint-color);
    font-weight: var(--font-weight-medium);
  }

  .nc-step-error .nc-step-title {
    color: var(--color-danger-default);
  }

  .nc-theme-dark .nc-step-error .nc-step-title {
    color: var(--color-danger-300);
  }

  .nc-step-desc {
    font-size: var(--font-size-xs);
    color: var(--text-hint-color);
    line-height: var(--line-height-sm);
  }

  .nc-step-connector {
    flex: 1 1 auto;
    height: 2px;
    min-width: 1rem;
    background: var(--border-basic-color);
    margin: 0.95rem var(--spacing-sm) 0;
    border-radius: var(--radius-full);
  }

  .nc-step-completed .nc-step-connector {
    background: var(--color-success-default);
  }

  .nc-stepper-vertical .nc-step-connector {
    position: absolute;
    left: 1.05rem;
    top: 2.15rem;
    bottom: 0.2rem;
    width: 2px;
    height: auto;
    min-width: 0;
    margin: 0;
  }

  /* ── NcDivider ────────────────────────────────────────────────────────── */
  .nc-divider {
    display: flex;
    align-items: center;
    width: 100%;
    color: var(--text-hint-color);
    font-size: var(--font-size-xs);
    font-weight: var(--font-weight-semibold);
  }

  .nc-divider-sm {
    margin: var(--spacing-sm) 0;
  }
  .nc-divider-md {
    margin: var(--spacing-md) 0;
  }
  .nc-divider-lg {
    margin: var(--spacing-lg) 0;
  }

  .nc-divider-line {
    flex: 1 1 auto;
    height: 0;
    border: none;
    border-top: var(--divider-width) solid var(--divider-color);
  }

  .nc-divider-dashed .nc-divider-line {
    border-top-style: dashed;
  }

  .nc-divider-dotted .nc-divider-line {
    border-top-style: dotted;
  }

  .nc-divider-label {
    padding: 0 var(--spacing-sm);
    white-space: nowrap;
  }

  .nc-divider-label-start .nc-divider-line-before {
    flex: 0 0 1.25rem;
  }

  .nc-divider-label-end .nc-divider-line-after {
    flex: 0 0 1.25rem;
  }

  .nc-divider-vertical {
    display: inline-flex;
    width: auto;
    min-height: 1.25rem;
    align-self: stretch;
    margin: 0 var(--spacing-sm);
  }

  .nc-divider-vertical.nc-divider-sm {
    margin: 0 var(--spacing-xs);
  }

  .nc-divider-vertical.nc-divider-lg {
    margin: 0 var(--spacing-md);
  }

  .nc-divider-vertical .nc-divider-line {
    width: 0;
    height: auto;
    align-self: stretch;
    border-top: none;
    border-left: var(--divider-width) solid var(--divider-color);
  }

  .nc-divider-vertical.nc-divider-dashed .nc-divider-line {
    border-left-style: dashed;
  }

  .nc-divider-vertical.nc-divider-dotted .nc-divider-line {
    border-left-style: dotted;
  }

  /* ── NcEmptyState ─────────────────────────────────────────────────────── */
  .nc-empty-state {
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    text-align: center;
    gap: var(--spacing-sm);
    padding: var(--spacing-2xl) var(--spacing-lg);
    background: var(--background-basic-color-1);
    border: 1px dashed var(--border-basic-color-2);
    border-radius: var(--radius-lg);
    color: var(--text-basic-color);
    box-sizing: border-box;
  }

  .nc-empty-state-compact {
    padding: var(--spacing-lg) var(--spacing-md);
  }

  .nc-empty-state-icon {
    width: 3rem;
    height: 3rem;
    border-radius: var(--radius-full);
    display: inline-flex;
    align-items: center;
    justify-content: center;
    background: var(--background-basic-color-3);
    color: var(--text-hint-color);
    border: 1px solid var(--border-basic-color);
  }

  .nc-empty-state-primary .nc-empty-state-icon {
    background: var(--color-primary-transparent-default);
    color: var(--color-primary-default);
    border-color: var(--color-primary-default);
  }

  .nc-empty-state-info .nc-empty-state-icon {
    color: var(--color-info-700);
    border-color: var(--color-info-700);
  }

  .nc-theme-dark .nc-empty-state-info .nc-empty-state-icon {
    color: var(--color-info-default);
    border-color: var(--color-info-default);
  }

  .nc-empty-state-success .nc-empty-state-icon {
    color: var(--color-success-default);
    border-color: var(--color-success-default);
  }

  .nc-empty-state-warning .nc-empty-state-icon {
    color: var(--color-warning-800);
    border-color: var(--color-warning-default);
  }

  .nc-theme-dark .nc-empty-state-warning .nc-empty-state-icon {
    color: var(--color-warning-300);
  }

  .nc-empty-state-danger .nc-empty-state-icon {
    color: var(--color-danger-default);
    border-color: var(--color-danger-default);
  }

  .nc-theme-dark .nc-empty-state-danger .nc-empty-state-icon {
    color: var(--color-danger-300);
    border-color: var(--color-danger-300);
  }

  .nc-empty-state-title {
    margin: 0;
    font-size: var(--font-size-md);
    font-weight: var(--font-weight-semibold);
    color: var(--text-basic-color);
  }

  .nc-empty-state-description {
    margin: 0;
    max-width: 44ch;
    font-size: var(--font-size-sm);
    line-height: var(--line-height-md);
    color: var(--text-hint-color);
  }

  .nc-empty-state-actions {
    display: flex;
    align-items: center;
    justify-content: center;
    flex-wrap: wrap;
    gap: var(--spacing-sm);
    margin-top: var(--spacing-xs);
  }

  /* ── Enhanced Component Motion & Shimmer (reduced-motion safe) ────────── */
  @keyframes nc-overlay-backdrop-in {
    from {
      opacity: 0;
    }
    to {
      opacity: 1;
    }
  }

  @keyframes nc-dialog-pop-in {
    from {
      opacity: 0;
      transform: scale(0.92) translateY(-18px);
    }
    to {
      opacity: 1;
      transform: scale(1) translateY(0);
    }
  }

  @keyframes nc-drawer-in-right {
    from {
      opacity: 0.35;
      transform: translateX(100%);
    }
    to {
      opacity: 1;
      transform: translateX(0);
    }
  }

  @keyframes nc-drawer-in-left {
    from {
      opacity: 0.35;
      transform: translateX(-100%);
    }
    to {
      opacity: 1;
      transform: translateX(0);
    }
  }

  @keyframes nc-drawer-in-top {
    from {
      opacity: 0.35;
      transform: translateY(-100%);
    }
    to {
      opacity: 1;
      transform: translateY(0);
    }
  }

  @keyframes nc-drawer-in-bottom {
    from {
      opacity: 0.35;
      transform: translateY(100%);
    }
    to {
      opacity: 1;
      transform: translateY(0);
    }
  }

  @keyframes nc-popover-pop-in {
    from {
      opacity: 0;
      scale: 0.92;
      translate: 0 -6px;
    }
    to {
      opacity: 1;
      scale: 1;
      translate: 0 0;
    }
  }

  @keyframes nc-dropdown-pop-in {
    from {
      opacity: 0;
      transform: translateY(-8px) scale(0.96);
    }
    to {
      opacity: 1;
      transform: translateY(0) scale(1);
    }
  }

  @keyframes nc-tooltip-pop-in {
    from {
      opacity: 0;
      transform: scale(0.9) translateY(4px);
    }
    to {
      opacity: 1;
      transform: scale(1) translateY(0);
    }
  }

  @keyframes nc-toast-glide-in {
    from {
      opacity: 0;
      transform: translateX(3rem) scale(0.95);
    }
    to {
      opacity: 1;
      transform: translateX(0) scale(1);
    }
  }

  @keyframes nc-skeleton-shimmer {
    0% {
      background-position: 100% 0;
    }
    100% {
      background-position: -100% 0;
    }
  }

  @media (prefers-reduced-motion: no-preference) {
    dialog.nc-dialog-native::backdrop,
    dialog.nc-drawer-native::backdrop {
      animation: nc-overlay-backdrop-in 220ms ease-out both;
    }

    .nc-dialog {
      animation: nc-dialog-pop-in 280ms cubic-bezier(0.16, 1, 0.3, 1) backwards;
    }

    dialog.nc-drawer-right .nc-drawer-panel {
      animation: nc-drawer-in-right 320ms cubic-bezier(0.16, 1, 0.3, 1) backwards;
    }

    dialog.nc-drawer-left .nc-drawer-panel {
      animation: nc-drawer-in-left 320ms cubic-bezier(0.16, 1, 0.3, 1) backwards;
    }

    dialog.nc-drawer-top .nc-drawer-panel {
      animation: nc-drawer-in-top 320ms cubic-bezier(0.16, 1, 0.3, 1) backwards;
    }

    dialog.nc-drawer-bottom .nc-drawer-panel {
      animation: nc-drawer-in-bottom 320ms cubic-bezier(0.16, 1, 0.3, 1) backwards;
    }

    .nc-popover-panel {
      animation: nc-popover-pop-in 220ms cubic-bezier(0.16, 1, 0.3, 1) backwards;
    }

    .nc-menu-panel,
    .nc-select-overlay-panel,
    .nc-datepicker-overlay-panel {
      animation: nc-dropdown-pop-in 200ms cubic-bezier(0.16, 1, 0.3, 1) backwards;
    }

    .nc-tooltip-bubble {
      animation: nc-tooltip-pop-in 180ms cubic-bezier(0.16, 1, 0.3, 1) backwards;
    }

    .nc-toast-wrapper {
      animation: nc-toast-glide-in 320ms cubic-bezier(0.16, 1, 0.3, 1) backwards;
    }

    .nc-skeleton-animated {
      background-image: linear-gradient(
        105deg,
        var(--background-basic-color-3) 25%,
        color-mix(in srgb, var(--color-primary-default) 16%, var(--background-basic-color-1)) 50%,
        var(--background-basic-color-3) 75%
      );
      background-size: 200% 100%;
      animation: nc-skeleton-shimmer 1.45s cubic-bezier(0.4, 0, 0.2, 1) infinite;
    }

    .nc-menu-trigger-btn {
      transition: background var(--transition-duration-fast) var(--transition-timing),
        border-color var(--transition-duration-fast) var(--transition-timing);
    }

    .nc-drawer-close-btn {
      transition: background var(--transition-duration-fast) var(--transition-timing),
        color var(--transition-duration-fast) var(--transition-timing);
    }

    .nc-breadcrumb-link {
      transition: color var(--transition-duration-fast) var(--transition-timing),
        background var(--transition-duration-fast) var(--transition-timing);
    }

    .nc-breadcrumb-ellipsis {
      transition: background var(--transition-duration-fast) var(--transition-timing),
        color var(--transition-duration-fast) var(--transition-timing);
    }

    .nc-avatar-clickable {
      transition: transform var(--transition-duration-fast) var(--transition-timing),
        box-shadow var(--transition-duration-fast) var(--transition-timing);
    }

    .nc-step-indicator {
      transition: background var(--transition-duration-fast) var(--transition-timing),
        border-color var(--transition-duration-fast) var(--transition-timing),
        color var(--transition-duration-fast) var(--transition-timing);
    }
  }

  /* ── Toast hover/focus progress pause (WCAG 2.2.1 / radix-ui#2233) ─────── */
  .nc-toast:hover .nc-toast-progress,
  .nc-toast:focus-within .nc-toast-progress {
    animation-play-state: paused;
  }

  /* ── RTL logical alignment for Slider, Toggle & Toast (fluentui#33592) ── */
  [dir='rtl'] .nc-slider-tick {
    transform: translateX(50%);
  }

  [dir='rtl'] .nc-toggle-checked .nc-toggle-thumb {
    transform: translateX(calc(-100% - var(--toggle-thumb-gap) * 2));
  }

  [dir='rtl'] .nc-toast-accent {
    left: auto;
    right: 0;
  }

  [dir='rtl'] .nc-toast-progress {
    transform-origin: right center;
  }

  /* ── Reduced-motion parity & minimal indeterminate loaders (angular#31265) ── */
  @media (prefers-reduced-motion: reduce) {
    .nc-menu-panel,
    .nc-tooltip-bubble,
    .nc-dialog,
    .nc-toast-wrapper {
      animation: none;
    }

    .nc-avatar-clickable:hover {
      transform: none;
    }

    .nc-progress-bar-indeterminate .nc-progress-bar-fill {
      animation-duration: 3.5s;
    }

    .nc-progress-bar-indeterminate .nc-progress-bar-ring {
      animation-duration: 2.5s;
    }

    .nc-spinner-icon,
    .nc-select-loading-spinner {
      animation-duration: 1.6s;
    }
  }

  /* ── Windows High Contrast Mode (forced-colors: active) ───────────────── */
  @media (forced-colors: active) {
    [ncButton] {
      border: 1px solid ButtonBorder !important;
    }

    [ncButton]:disabled,
    [ncButton][aria-disabled='true'] {
      border-color: GrayText !important;
      color: GrayText !important;
      background: ButtonFace !important;
      opacity: 1 !important;
    }

    .nc-toggle-track {
      border: 1px solid ButtonBorder !important;
      background: Canvas !important;
    }

    .nc-toggle-thumb {
      background: ButtonText !important;
    }

    .nc-toggle-checked .nc-toggle-track {
      forced-color-adjust: none;
      background: Highlight !important;
      border-color: Highlight !important;
    }

    .nc-toggle-checked .nc-toggle-thumb {
      forced-color-adjust: none;
      background: HighlightText !important;
    }

    .nc-toggle-disabled,
    .nc-toggle-disabled .nc-toggle-track,
    .nc-toggle-disabled.nc-toggle-checked .nc-toggle-track {
      forced-color-adjust: none;
      background: Canvas !important;
      border-color: GrayText !important;
      color: GrayText !important;
      opacity: 1 !important;
    }

    .nc-toggle-disabled .nc-toggle-thumb,
    .nc-toggle-disabled.nc-toggle-checked .nc-toggle-thumb {
      forced-color-adjust: none;
      background: GrayText !important;
    }

    .nc-checkbox-box,
    .nc-radio-button-control {
      border-color: ButtonBorder !important;
      background: Canvas !important;
    }

    .nc-checkbox.nc-checkbox-checked .nc-checkbox-box,
    .nc-checkbox.nc-checkbox-indeterminate .nc-checkbox-box,
    .nc-radio-button-checked .nc-radio-button-control {
      forced-color-adjust: none;
      background: Highlight !important;
      border-color: Highlight !important;
      color: HighlightText !important;
    }

    .nc-radio-button-checked .nc-radio-button-dot {
      forced-color-adjust: none;
      background: HighlightText !important;
    }

    .nc-checkbox.nc-checkbox-disabled,
    .nc-radio-button-disabled,
    .nc-slider.nc-slider-disabled {
      opacity: 1 !important;
      color: GrayText !important;
    }

    .nc-checkbox.nc-checkbox-disabled .nc-checkbox-box,
    .nc-checkbox.nc-checkbox-disabled.nc-checkbox-checked .nc-checkbox-box,
    .nc-checkbox.nc-checkbox-disabled.nc-checkbox-indeterminate .nc-checkbox-box,
    .nc-radio-button-disabled .nc-radio-button-control,
    .nc-radio-button-disabled.nc-radio-button-checked .nc-radio-button-control {
      forced-color-adjust: none;
      background: Canvas !important;
      border-color: GrayText !important;
      color: GrayText !important;
    }

    .nc-radio-button-disabled.nc-radio-button-checked .nc-radio-button-dot {
      forced-color-adjust: none;
      background: GrayText !important;
    }

    .nc-slider-track {
      border: 1px solid ButtonBorder !important;
      background: Canvas !important;
    }

    .nc-slider-fill {
      forced-color-adjust: none;
      background: Highlight !important;
    }

    .nc-slider-tick {
      border: 1px solid CanvasText !important;
      background: Canvas !important;
    }

    .nc-slider-tick.nc-slider-tick-active {
      forced-color-adjust: none;
      background: Highlight !important;
      border-color: Highlight !important;
    }

    .nc-slider.nc-slider-disabled .nc-slider-fill,
    .nc-slider.nc-slider-disabled .nc-slider-tick-active {
      forced-color-adjust: none;
      background: GrayText !important;
      border-color: GrayText !important;
    }

    .nc-progress-bar-track {
      border: 1px solid CanvasText !important;
      background: Canvas !important;
    }

    .nc-progress-bar-fill {
      forced-color-adjust: none;
      background: Highlight !important;
      background-image: none !important;
    }

    .nc-tabs-tab-active {
      border-bottom-color: Highlight !important;
      color: Highlight !important;
    }

    .nc-tabs-tab-active.nc-tabs-tab-disabled {
      border-bottom-color: GrayText !important;
      color: GrayText !important;
      opacity: 1 !important;
    }

    .nc-dialog,
    .nc-drawer-panel,
    .nc-popover-panel,
    .nc-menu-panel,
    .nc-select-panel,
    .nc-datepicker-panel,
    .nc-tooltip-bubble,
    .nc-toast {
      border: 1px solid CanvasText !important;
    }

    .nc-select-option-active,
    .nc-select-option-selected,
    .nc-tree-node-selected,
    .nc-chip-selected,
    .nc-datepicker-day-selected,
    .nc-datepicker-cell-active {
      forced-color-adjust: none;
      background: Highlight !important;
      color: HighlightText !important;
    }

    [ncButton]:focus-visible,
    input.nc-input:focus-visible,
    textarea.nc-input:focus-visible,
    nc-select:focus-visible,
    .nc-datepicker:not(.nc-datepicker-disabled) .nc-datepicker-trigger:focus-within,
    .nc-toggle:focus-visible .nc-toggle-track,
    .nc-checkbox:has(.nc-checkbox-input:focus-visible) .nc-checkbox-box,
    .nc-radio-button:focus-visible .nc-radio-button-control {
      outline: 2px solid Highlight !important;
      outline-offset: 2px !important;
    }

    .nc-row-clickable:focus-visible,
    .nc-menu-item-btn:focus-visible {
      outline: 2px solid Highlight !important;
      outline-offset: -2px !important;
    }
  }
}
`;
}

/**
 * Strip leading `@layer ...;` header when concatenating into combined `nulweld-styles.css`.
 * @param {string} css
 */
function stripLayerHeader(css) {
  return css.replace(/^@layer\s+(?:rc|nc)\.reset,\s*(?:rc|nc)\.tokens,\s*(?:rc|nc)\.base,\s*(?:rc|nc)\.components;\r?\n*/m, '');
}

/**
 * Extract all `var(--token)` names referenced in a CSS string.
 * @param {string} css
 * @returns {Set<string>}
 */
function extractVarRefs(css) {
  return new Set([...css.matchAll(/var\(\s*--([a-zA-Z0-9_-]+)/g)].map((m) => m[1]));
}

/**
 * Extract all `--token:` definitions in a CSS string.
 * @param {string} css
 * @returns {Set<string>}
 */
function extractVarDefs(css) {
  return new Set([...css.matchAll(/--([a-zA-Z0-9_-]+)\s*:/g)].map((m) => m[1]));
}

/**
 * Sync and compile all Nulweld Components tokens, base styles, and component SCSS
 * stylesheets into `outDir`.
 *
 * @param {{ fromDir?: string, outDir?: string }} [options]
 */
export function syncNulweldStyles(options = {}) {
  const fromDir = resolveSourceDir(options.fromDir);
  const outDir = resolveCanonicalPath(options.outDir || __dirname);
  const layout = resolveSourceLayout(fromDir);
  const libRoot = resolveCanonicalPath(layout.libRoot);
  const pkgRoot = resolveCanonicalPath(layout.pkgRoot);

  let sourcePackage = '@nulweld/theme';
  let sourceVersion = 'unknown';
  const pkgJsonCandidate = path.join(pkgRoot, 'package.json');
  if (fs.existsSync(pkgJsonCandidate)) {
    const pkgJsonPath = assertPathInside(pkgRoot, pkgJsonCandidate, 'package.json');
    const pkgMeta = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8'));
    if (typeof pkgMeta.name === 'string' && pkgMeta.name.startsWith('@nulweld/')) {
      sourcePackage = pkgMeta.name;
    }
    if (pkgMeta.version) sourceVersion = pkgMeta.version;
  }

  /** @type {Array<{ id: string, kind: 'mapping' | 'theme' | 'base' | 'component', file: string, selector: string | null, sha256: string, bytes: number }>} */
  const sources = [];

  // ── 1. Parse real `$rc-mapping` & themes (`_default.scss`, `_dark.scss`, ...) ─
  const mappingFile = assertPathInside(
    libRoot,
    path.join(libRoot, 'styles', 'theming', '_mapping.scss'),
    'mapping file',
  );
  const mappingRaw = fs.readFileSync(mappingFile, 'utf8');
  const mappingMap = parseSassMap(mappingRaw, 'rc-mapping');
  sources.push({
    id: 'mapping',
    kind: 'mapping',
    file: path.relative(libRoot, mappingFile).replace(/\\/g, '/'),
    selector: null,
    sha256: sha256(mappingRaw),
    bytes: Buffer.byteLength(mappingRaw, 'utf8'),
  });

  const rawThemes = discoverThemes(libRoot);
  /** @type {Map<string, Map<string, string>>} */
  const registeredThemes = new Map();

  for (const t of rawThemes) {
    assertSafeIdentifier(t.name, 'theme name');
    sources.push({
      id: `theme:${t.name}`,
      kind: 'theme',
      file: path.relative(libRoot, t.file).replace(/\\/g, '/'),
      selector: t.name === 'default' ? ':root, .nc-theme-default' : `.nc-theme-${t.name}`,
      sha256: sha256(t.raw),
      bytes: Buffer.byteLength(t.raw, 'utf8'),
    });

    const merged = new Map(mappingMap);
    if (t.parent && registeredThemes.has(t.parent)) {
      for (const [k, v] of registeredThemes.get(t.parent) || []) {
        merged.set(k, v);
      }
    }
    for (const [k, v] of t.map) {
      merged.set(k, v);
    }
    if (t.name === 'default') {
      for (const [k, v] of Object.entries(DEFAULT_THEME_TOKEN_OVERRIDES)) {
        merged.set(k, v);
      }
    } else if (t.name === 'dark') {
      for (const [k, v] of Object.entries(DARK_THEME_TOKEN_OVERRIDES)) {
        if (merged.has(k) && merged.has(v)) {
          merged.set(k, v);
        }
      }
    }
    registeredThemes.set(t.name, merged);
  }

  // ── 2. Compile real `styles/_globals.scss` -> `base.css` ───────────────────
  const globalsFile = assertPathInside(libRoot, path.join(libRoot, 'styles', '_globals.scss'), 'globals file');
  const globalsRaw = fs.readFileSync(globalsFile, 'utf8');
  sources.push({
    id: 'globals',
    kind: 'base',
    file: path.relative(libRoot, globalsFile).replace(/\\/g, '/'),
    selector: null,
    sha256: sha256(globalsRaw),
    bytes: Buffer.byteLength(globalsRaw, 'utf8'),
  });
  const globalsPreprocessed = preprocessThemeScss(globalsRaw, ':root');
  const globalsCompiled = rewriteRcCssToNc(
    compileScss(globalsPreprocessed, globalsFile, { rootDir: libRoot }).css.trim(),
  );
  const baseCss = `/* =============================================================================
 * @nulweld/styles — Base & Global Typography (Nulweld Components)
 * ============================================================================= */

${LAYER_HEADER}

@layer nc.base {
${globalsCompiled
  .split('\n')
  .map((l) => (l ? `  ${l}` : ''))
  .join('\n')}
}
`;

  // ── 3. Compile ALL component stylesheets (buffered in memory) ──────────────
  const discoveredComponents = discoverComponentStyles(libRoot, pkgRoot);
  const componentsOutDir = path.join(outDir, 'components');

  /** @type {Array<{ folder: string, selector: string, css: string, perFileCss: string }>} */
  const compiledComponents = [];

  for (const comp of discoveredComponents) {
    assertSafeIdentifier(comp.folder, 'component folder');
    const safeSelector = assertSafeSelector(comp.selector, `component selector "${comp.folder}"`);
    const safeScssFile = assertPathInside(libRoot, comp.scssFile, `component stylesheet "${comp.folder}"`);
    const raw = fs.readFileSync(safeScssFile, 'utf8');
    const preprocessed = preprocessThemeScss(raw, safeSelector);
    const { css } = compileScss(preprocessed, safeScssFile, { rootDir: libRoot });
    const trimmedCss = rewriteRcCssToNc(dedupeCompoundAncestorSelectors(css.trim()));
    const ncSelector = rewriteRcCssToNc(safeSelector);

    sources.push({
      id: `component:${comp.folder}`,
      kind: 'component',
      file: path.relative(libRoot, safeScssFile).replace(/\\/g, '/'),
      selector: ncSelector,
      sha256: sha256(raw),
      bytes: Buffer.byteLength(raw, 'utf8'),
    });

    const perFileCss = `/* Nulweld Components (@nulweld/styles): nc-${comp.folder}.css */\n${LAYER_HEADER}\n\n@layer nc.components {\n${trimmedCss
      .split('\n')
      .map((l) => (l ? `  ${l}` : ''))
      .join('\n')}\n}\n`;

    compiledComponents.push({ folder: comp.folder, selector: ncSelector, css: trimmedCss, perFileCss });
  }

  const componentsCss = `/* =============================================================================
 * @nulweld/styles — Compiled Component Styles (${compiledComponents.length} Nulweld Components)
 * =============================================================================
 * Automatically generated by \`sync-styles.mjs\`.
 * Do NOT hand-edit — run \`npm run sync:styles\` to regenerate.
 * ============================================================================= */

${LAYER_HEADER}

@layer nc.components {
${compiledComponents
  .map(
    (c) =>
      `  /* ── nc-${c.folder} (${c.selector}) ───────────────────────────────────── */\n` +
      c.css
        .split('\n')
        .map((l) => (l ? `  ${l}` : ''))
        .join('\n'),
  )
  .join('\n\n')}
}
`;

  // ── 4. Bridge CSS ──────────────────────────────────────────────────────────
  const bridgeCss = generateBridgeCss();

  // ── 5. Emit `tokens.css` from REAL theme maps (+ compat aliases for upstream refs) ─
  const defaultTheme = registeredThemes.get('default');
  if (!defaultTheme) {
    throw new Error('Default theme was not registered in styles/_themes.scss');
  }

  // Detect any `var(--key)` referenced in compiled styles/mapping missing from upstream defaultTheme
  const allReferenced = new Set([
    ...extractVarRefs(baseCss),
    ...extractVarRefs(componentsCss),
    ...extractVarRefs(bridgeCss),
  ]);
  for (const [, val] of defaultTheme) {
    if (COMPAT_TOKEN_ALIASES[val]) {
      allReferenced.add(val);
    }
  }

  /** @type {Array<[string, string]>} */
  const compatEntries = [];
  for (const [aliasKey, targetKey] of Object.entries(COMPAT_TOKEN_ALIASES)) {
    if (!defaultTheme.has(aliasKey) && (allReferenced.has(aliasKey) || aliasKey.startsWith('border-basic-color-'))) {
      compatEntries.push([aliasKey, targetKey]);
      defaultTheme.set(aliasKey, targetKey);
      for (const [tName, tMap] of registeredThemes) {
        if (tName !== 'default' && !tMap.has(aliasKey)) {
          tMap.set(aliasKey, targetKey);
        }
      }
    }
  }

  // Emit theme CSS blocks matching `_install.scss` semantics
  /** @type {string[]} */
  const tokenBlocks = [];

  // Default (light) theme block on `:root, .nc-theme-default`
  {
    /** @type {string[]} */
    const lines = ['  :root,', '  .nc-theme-default {'];
    for (const [key, value] of defaultTheme) {
      assertSafeTokenKey(key, 'default theme token key');
      assertSafeCssValue(value, `default theme token value for "${key}"`);
      if (key.startsWith('_')) {
        lines.push(`    ${key.slice(1)}: ${value};`);
      } else if (!value.startsWith('_') && defaultTheme.has(value)) {
        lines.push(`    --${key}: var(--${value});`);
      } else {
        lines.push(`    --${key}: ${value};`);
      }
    }
    lines.push('  }');
    tokenBlocks.push(lines.join('\n'));
  }

  // Non-default themes (e.g., `.nc-theme-dark`): emit direct `_` props, overridden keys,
  // and any alias whose resolved terminal value differs from `default` (so nested theme subtrees work!).
  for (const t of rawThemes) {
    if (t.name === 'default') continue;
    assertSafeIdentifier(t.name, 'theme name');
    const merged = registeredThemes.get(t.name);
    if (!merged) continue;
    /** @type {string[]} */
    const lines = [`  .nc-theme-${t.name} {`];
    for (const [key, value] of merged) {
      assertSafeTokenKey(key, `theme "${t.name}" token key`);
      assertSafeCssValue(value, `theme "${t.name}" token value for "${key}"`);
      if (key.startsWith('_')) {
        lines.push(`    ${key.slice(1)}: ${value};`);
        continue;
      }
      const isDirectOverride =
        t.map.has(key) ||
        (t.name === 'dark' && Object.prototype.hasOwnProperty.call(DARK_THEME_TOKEN_OVERRIDES, key));
      const defaultResolved = deepResolveValue(defaultTheme, defaultTheme.get(key) || '');
      const themeResolved = deepResolveValue(merged, value);
      if (isDirectOverride || defaultResolved !== themeResolved) {
        if (!value.startsWith('_') && merged.has(value)) {
          lines.push(`    --${key}: var(--${value});`);
        } else {
          lines.push(`    --${key}: ${value};`);
        }
      }
    }
    lines.push('  }');
    tokenBlocks.push(lines.join('\n'));
  }

  const tokensCss = `/* =============================================================================
 * @nulweld/styles — Design Tokens (Nulweld Components Fluent Theme)
 * =============================================================================
 * Automatically generated by \`sync-styles.mjs\`.
 * Do NOT hand-edit — run \`npm run sync:styles\` to regenerate.
 * ============================================================================= */

${LAYER_HEADER}

@layer nc.tokens {
${tokenBlocks.join('\n\n')}
}
`;

  // ── 6. Combine into zero-waterfall `nulweld-styles.css` ────────────────────
  const nulweldStylesCss = `/* =============================================================================
 * @nulweld/styles — Combined Zero-Waterfall Stylesheet (Nulweld Components)
 * =============================================================================
 * Compiled for Nulweld Components (${compiledComponents.length} component stylesheets + bridge + ${rawThemes.length} themes).
 * ============================================================================= */

${LAYER_HEADER}

${stripLayerHeader(tokensCss)}
${stripLayerHeader(baseCss)}
${stripLayerHeader(componentsCss)}
${stripLayerHeader(bridgeCss)}`;

  // ── 7. Strict Quality & Token Parity Verification ──────────────────────────
  /** @type {Record<string, string>} */
  const emittedMap = {
    'tokens.css': tokensCss,
    'base.css': baseCss,
    'components.css': componentsCss,
    'bridge.css': bridgeCss,
    'nulweld-styles.css': nulweldStylesCss,
  };
  for (const c of compiledComponents) {
    emittedMap[`components/nc-${c.folder}.css`] = c.perFileCss;
  }

  for (const [name, content] of Object.entries(emittedMap)) {
    for (const forbidden of [
      'rc-theme(',
      '@include rc-',
      ':host',
      '::ng-deep',
      '@layer rc.',
      '[rcButton]',
      '[rcInput]',
      '[rcTable]',
      '[rcDialog',
      '--rc-',
      '--rcb-',
    ]) {
      if (content.includes(forbidden)) {
        throw new Error(`Sync verification failed: "${forbidden}" leaked into ${name}`);
      }
    }
    if (/(?<![a-zA-Z0-9_-])rc-[a-z0-9]/.test(content)) {
      throw new Error(`Sync verification failed: legacy "rc-*" identifier leaked into ${name}`);
    }
  }

  const definedTokens = extractVarDefs(tokensCss);
  /** @type {string[]} */
  const missingTokens = [];
  for (const [name, content] of Object.entries(emittedMap)) {
    for (const ref of extractVarRefs(content)) {
      if (!definedTokens.has(ref)) {
        missingTokens.push(`${name}: --${ref}`);
      }
    }
  }
  if (missingTokens.length > 0) {
    throw new Error(`Sync token parity failed — undefined CSS variables:\n${missingTokens.join('\n')}`);
  }

  // ── 8. Write all artifacts + prune stale component CSS + `sync-manifest.json` ─
  fs.mkdirSync(outDir, { recursive: true });
  const safeComponentsOutDir = assertPathInside(outDir, componentsOutDir, 'components output directory');
  fs.mkdirSync(safeComponentsOutDir, { recursive: true });

  const expectedComponentFiles = new Set();
  for (const c of compiledComponents) {
    assertSafeIdentifier(c.folder, 'component folder');
    const fileName = `nc-${c.folder}.css`;
    expectedComponentFiles.add(fileName);
    const outFile = assertPathInside(
      safeComponentsOutDir,
      path.join(safeComponentsOutDir, fileName),
      `component output "${c.folder}"`,
    );
    fs.writeFileSync(outFile, c.perFileCss, 'utf8');
  }

  for (const entry of fs.readdirSync(safeComponentsOutDir, { withFileTypes: true })) {
    if (entry.isFile() && /^(?:rc|nc)-.*\.css$/.test(entry.name) && !expectedComponentFiles.has(entry.name)) {
      const stalePath = assertPathInside(
        safeComponentsOutDir,
        path.join(safeComponentsOutDir, entry.name),
        `stale component "${entry.name}"`,
      );
      fs.unlinkSync(stalePath);
    }
  }

  fs.writeFileSync(assertPathInside(outDir, path.join(outDir, 'tokens.css'), 'tokens.css'), tokensCss, 'utf8');
  fs.writeFileSync(assertPathInside(outDir, path.join(outDir, 'base.css'), 'base.css'), baseCss, 'utf8');
  fs.writeFileSync(assertPathInside(outDir, path.join(outDir, 'components.css'), 'components.css'), componentsCss, 'utf8');
  fs.writeFileSync(assertPathInside(outDir, path.join(outDir, 'bridge.css'), 'bridge.css'), bridgeCss, 'utf8');
  fs.writeFileSync(assertPathInside(outDir, path.join(outDir, 'nulweld-styles.css'), 'nulweld-styles.css'), nulweldStylesCss, 'utf8');

  const manifest = {
    sourcePackage,
    sourceVersion,
    themes: rawThemes.map((t) => t.name),
    tokenCount: definedTokens.size,
    componentCount: compiledComponents.length,
    compatAliases: Object.fromEntries(compatEntries),
    selectors: compiledComponents.map((c) => ({
      component: c.folder,
      output: `components/nc-${c.folder}.css`,
      selector: c.selector,
    })),
    sources,
  };

  fs.writeFileSync(
    assertPathInside(outDir, path.join(outDir, 'sync-manifest.json'), 'sync-manifest.json'),
    JSON.stringify(manifest, null, 2) + '\n',
    'utf8',
  );

  return manifest;
}

/**
 * Regenerate `bridge.css` and re-bundle `nulweld-styles.css` against the already-synced
 * `tokens.css`, `base.css`, `components.css`, and `sync-manifest.json` in `outDir`
 * with full forbidden-directive and CSS-token-parity verification.
 *
 * @param {{ outDir?: string }} [options]
 */
export function syncBridgeStyles(options = {}) {
  const outDir = resolveCanonicalPath(options.outDir || __dirname);
  const tokensPath = assertPathInside(outDir, path.join(outDir, 'tokens.css'), 'tokens.css');
  const basePath = assertPathInside(outDir, path.join(outDir, 'base.css'), 'base.css');
  const componentsPath = assertPathInside(outDir, path.join(outDir, 'components.css'), 'components.css');
  const manifestPath = assertPathInside(outDir, path.join(outDir, 'sync-manifest.json'), 'sync-manifest.json');

  const tokensCss = fs.readFileSync(tokensPath, 'utf8');
  const baseCss = fs.readFileSync(basePath, 'utf8');
  const componentsCss = fs.readFileSync(componentsPath, 'utf8');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const bridgeCss = generateBridgeCss();

  const nulweldStylesCss = `/* =============================================================================
 * @nulweld/styles — Combined Zero-Waterfall Stylesheet (Nulweld Components)
 * =============================================================================
 * Compiled for Nulweld Components (${manifest.componentCount} component stylesheets + bridge + ${manifest.themes.length} themes).
 * ============================================================================= */

${LAYER_HEADER}

${stripLayerHeader(tokensCss)}
${stripLayerHeader(baseCss)}
${stripLayerHeader(componentsCss)}
${stripLayerHeader(bridgeCss)}`;

  const emittedMap = {
    'bridge.css': bridgeCss,
    'nulweld-styles.css': nulweldStylesCss,
  };
  for (const [name, content] of Object.entries(emittedMap)) {
    for (const forbidden of [
      'rc-theme(',
      '@include rc-',
      ':host',
      '::ng-deep',
      '@layer rc.',
      '[rcButton]',
      '[rcInput]',
      '[rcTable]',
      '[rcDialog',
      '--rc-',
      '--rcb-',
    ]) {
      if (content.includes(forbidden)) {
        throw new Error(`Sync verification failed: "${forbidden}" leaked into ${name}`);
      }
    }
    if (/(?<![a-zA-Z0-9_-])rc-[a-z0-9]/.test(content)) {
      throw new Error(`Sync verification failed: legacy "rc-*" identifier leaked into ${name}`);
    }
  }

  const definedTokens = extractVarDefs(tokensCss);
  /** @type {string[]} */
  const missingTokens = [];
  for (const [name, content] of Object.entries(emittedMap)) {
    for (const ref of extractVarRefs(content)) {
      if (!definedTokens.has(ref)) {
        missingTokens.push(`${name}: --${ref}`);
      }
    }
  }
  if (missingTokens.length > 0) {
    throw new Error(`Sync token parity failed — undefined CSS variables:\n${missingTokens.join('\n')}`);
  }

  fs.writeFileSync(assertPathInside(outDir, path.join(outDir, 'bridge.css'), 'bridge.css'), bridgeCss, 'utf8');
  fs.writeFileSync(assertPathInside(outDir, path.join(outDir, 'nulweld-styles.css'), 'nulweld-styles.css'), nulweldStylesCss, 'utf8');
  return manifest;
}

// CLI execution
if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  const args = process.argv.slice(2);
  /** @type {string | undefined} */
  let fromDir;
  let outDir = __dirname;
  let bridgeOnly = false;

  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--from' && args[i + 1]) {
      fromDir = args[++i];
    } else if (args[i] === '--out' && args[i + 1]) {
      outDir = args[++i];
    } else if (args[i] === '--bridge-only') {
      bridgeOnly = true;
    }
  }

  if (bridgeOnly) {
    const manifest = syncBridgeStyles({ outDir });
    console.log(
      `[sync-styles] Rebuilt bridge.css + nulweld-styles.css (${manifest.componentCount} components, ${manifest.tokenCount} CSS tokens, 0 missing refs)`,
    );
  } else {
    const manifest = syncNulweldStyles({ fromDir, outDir });
    console.log(
      `[sync-styles] Compiled ${manifest.componentCount} Nulweld Components + ${manifest.themes.length} themes (${manifest.tokenCount} CSS tokens, 0 missing refs)`,
    );
  }
}
