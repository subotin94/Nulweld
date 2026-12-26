/**
 * HTML helpers: import-map injection, XSS-safe script JSON & attribute escaping,
 * tag attribute parsing, and HMR script injection for `@nulweld/cli`.
 * Zero external dependencies.
 */

import { HMR_CLIENT_SCRIPT } from './constants.mjs';

export const IMPORTMAP_TAG_RE = /<script\b[^>]*\btype\s*=\s*(?:["']importmap["']|importmap\b)[^>]*>([\s\S]*?)<\/script>/i;

export function serializeJsonForScript(data) {
  return JSON.stringify(data, null, 2)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

export function escapeHtmlAttr(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

export function parseHtmlTagAttrs(attrStr) {
  const attrs = Object.create(null);
  const attrRe = /([a-zA-Z_:][a-zA-Z0-9_.:-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  let m;
  while ((m = attrRe.exec(attrStr)) !== null) {
    const name = m[1].toLowerCase();
    const val = m[2] !== undefined ? m[2] : m[3] !== undefined ? m[3] : m[4] !== undefined ? m[4] : '';
    attrs[name] = val;
  }
  return attrs;
}

export function hasImportMapTag(html) {
  return /<script\b[^>]*\btype\s*=\s*(?:["']importmap["']|importmap\b)[^>]*>/i.test(html);
}

export function injectIntoHead(html, snippet) {
  const headMatch = html.match(/<head\b[^>]*>/i);
  if (headMatch) {
    const insertPos = headMatch.index + headMatch[0].length;
    return `${html.slice(0, insertPos)}\n  ${snippet}${html.slice(insertPos)}`;
  }
  return `${snippet}\n${html}`;
}

export function injectBeforeBodyClose(html, snippet) {
  const idx = html.search(/<\/body\s*>/i);
  if (idx !== -1) {
    return `${html.slice(0, idx)}${snippet}\n${html.slice(idx)}`;
  }
  return `${html}\n${snippet}`;
}

export function transformDevHtml(html, resolveImports, npmImports = {}) {
  let result = html;
  const mergedImports = { ...(npmImports || {}), ...(resolveImports || {}) };
  const hasMerged = Object.keys(mergedImports).length > 0;

  if (!hasImportMapTag(result)) {
    if (hasMerged) {
      const importMapTag = `<script type="importmap">\n${serializeJsonForScript({ imports: mergedImports })}\n  </script>`;
      result = injectIntoHead(result, importMapTag);
    }
  } else if (hasMerged) {
    // Merge discovered workspace lib / nulweld.json / consumer npm imports into existing HTML importmap
    // without overriding explicit entries declared in the HTML file.
    result = result.replace(IMPORTMAP_TAG_RE, (fullMatch, body) => {
      try {
        const parsed = JSON.parse(body);
        const existing = parsed && typeof parsed.imports === 'object' ? parsed.imports : {};
        const combined = { ...mergedImports, ...existing };
        return `<script type="importmap">\n${serializeJsonForScript({ ...parsed, imports: combined })}\n  </script>`;
      } catch {
        return fullMatch;
      }
    });
  }

  if (!result.includes('/__nulweld_hmr')) {
    result = injectBeforeBodyClose(result, HMR_CLIENT_SCRIPT);
  }
  return result;
}
