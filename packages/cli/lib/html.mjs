/**
 * HTML helpers: import-map injection, XSS-safe script JSON & attribute escaping,
 * tag attribute parsing, comment/rawtext-aware tag scanning, and HMR script injection
 * for `@nulweld/cli`. Zero external dependencies.
 */

import { HMR_CLIENT_SCRIPT } from './constants.mjs';

export const IMPORTMAP_TAG_RE = /<script\b([^>]*\btype\s*=\s*(?:["']importmap["']|importmap\b)[^>]*)>([\s\S]*?)<\/script(?=[\t\n\f\r />])[^>]*>/i;

const HMR_SENTINEL_RE = /<script\b[^>]*\bid\s*=\s*(?:["']__nulweld_hmr_client["']|__nulweld_hmr_client\b)/i;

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

/**
 * Scan HTML top-level tags while skipping HTML comments (`<!--...-->`) and rawtext bodies
 * of `<script>...</script>` and `<style>...</style>`.
 */
export function scanHtmlTags(html) {
  const tags = [];
  const len = html.length;
  let i = 0;

  while (i < len) {
    const lt = html.indexOf('<', i);
    if (lt === -1) break;

    // HTML5 comment `<!-- ... -->` (including abrupt-closing `<!-->`, `<!--->`, and `--!>` end)
    if (html.startsWith('<!--', lt)) {
      if (html.startsWith('<!-->', lt)) {
        i = lt + 5;
        continue;
      }
      if (html.startsWith('<!--->', lt)) {
        i = lt + 6;
        continue;
      }
      const endNormal = html.indexOf('-->', lt + 4);
      const endBang = html.indexOf('--!>', lt + 4);
      if (endNormal === -1 && endBang === -1) {
        i = len;
      } else if (endBang === -1 || (endNormal !== -1 && endNormal < endBang)) {
        i = endNormal + 3;
      } else {
        i = endBang + 4;
      }
      continue;
    }

    // Doctype / declaration / CDATA / processing instruction
    const nextChar = html[lt + 1] || '';
    if (nextChar === '!' || nextChar === '?') {
      const gt = html.indexOf('>', lt + 2);
      i = gt === -1 ? len : gt + 1;
      continue;
    }

    const isClose = nextChar === '/';
    const nameStart = lt + (isClose ? 2 : 1);
    if (nameStart >= len || !/[a-zA-Z]/.test(html[nameStart])) {
      i = lt + 1;
      continue;
    }
    let nameEnd = nameStart + 1;
    while (nameEnd < len && /[a-zA-Z0-9:_-]/.test(html[nameEnd])) nameEnd++;
    const name = html.slice(nameStart, nameEnd).toLowerCase();

    // Find closing `>` respecting quoted attribute values
    let p = nameEnd;
    let quote = null;
    while (p < len) {
      const c = html[p];
      if (quote) {
        if (c === quote) quote = null;
      } else if (c === '"' || c === "'") {
        quote = c;
      } else if (c === '>') {
        break;
      }
      p++;
    }
    if (p >= len) break;
    const tagEnd = p + 1;
    const rawAttrs = isClose ? '' : html.slice(nameEnd, p);

    if (!isClose && (name === 'script' || name === 'style')) {
      const closeRe =
        name === 'script'
          ? /<\/script(?=[\t\n\f\r />])[^>]*>/gi
          : /<\/style(?=[\t\n\f\r />])[^>]*>/gi;
      closeRe.lastIndex = tagEnd;
      const closeMatch = closeRe.exec(html);
      const bodyEnd = closeMatch ? closeMatch.index : len;
      const fullEnd = closeMatch ? closeMatch.index + closeMatch[0].length : len;
      tags.push({
        name,
        isClose: false,
        start: lt,
        attrsStart: nameEnd,
        openEnd: tagEnd,
        bodyStart: tagEnd,
        bodyEnd,
        end: fullEnd,
        rawAttrs,
        openTag: html.slice(lt, tagEnd),
        closeTag: closeMatch ? closeMatch[0] : `</${name}>`,
      });
      i = fullEnd;
      continue;
    }

    tags.push({
      name,
      isClose,
      start: lt,
      attrsStart: isClose ? p : nameEnd,
      openEnd: tagEnd,
      end: tagEnd,
      rawAttrs,
    });
    i = tagEnd;
  }

  return tags;
}

export function findImportMapTag(html) {
  for (const tag of scanHtmlTags(html)) {
    if (tag.isClose || tag.name !== 'script') continue;
    const attrs = parseHtmlTagAttrs(tag.rawAttrs);
    if (String(attrs.type || '').trim().toLowerCase() === 'importmap') {
      return tag;
    }
  }
  return null;
}

export function hasImportMapTag(html) {
  return findImportMapTag(html) !== null;
}

export function injectIntoHead(html, snippet) {
  const tags = scanHtmlTags(html);
  const headOpen = tags.find((t) => !t.isClose && t.name === 'head');
  if (headOpen) {
    return `${html.slice(0, headOpen.end)}\n  ${snippet}${html.slice(headOpen.end)}`;
  }
  return `${snippet}\n${html}`;
}

export function injectBeforeHeadClose(html, snippet) {
  const tags = scanHtmlTags(html);
  let lastHeadClose = null;
  for (const t of tags) {
    if (t.isClose && t.name === 'head') lastHeadClose = t;
  }
  if (lastHeadClose) {
    return `${html.slice(0, lastHeadClose.start)}${snippet}\n${html.slice(lastHeadClose.start)}`;
  }
  return `${html}\n${snippet}`;
}

export function injectBeforeBodyClose(html, snippet) {
  const tags = scanHtmlTags(html);
  let lastBodyClose = null;
  for (const t of tags) {
    if (t.isClose && t.name === 'body') lastBodyClose = t;
  }
  if (lastBodyClose) {
    return `${html.slice(0, lastBodyClose.start)}${snippet}\n${html.slice(lastBodyClose.start)}`;
  }
  return `${html}\n${snippet}`;
}

function isExternalImportMapUrl(target) {
  if (typeof target !== 'string') return false;
  const normalized = target.replace(/^[\u0000-\u0020]+|[\u0000-\u0020]+$/g, '').replace(/[\t\r\n]+/g, '');
  return /^(?:\/\/|[a-zA-Z][a-zA-Z0-9+.-]*:)/.test(normalized);
}

function sanitizeImportMapEntries(obj) {
  const out = {};
  let removed = false;
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    return { entries: out, removed };
  }
  for (const [k, v] of Object.entries(obj)) {
    if (k === '__proto__' || k === 'constructor' || k === 'prototype') {
      removed = true;
      continue;
    }
    if (isExternalImportMapUrl(k) || isExternalImportMapUrl(v)) {
      removed = true;
      continue;
    }
    out[k] = v;
  }
  return { entries: out, removed };
}

export function transformDevHtml(html, resolveImports, npmImports = {}) {
  let result = html;
  const mergedImports = {
    ...sanitizeImportMapEntries(npmImports).entries,
    ...sanitizeImportMapEntries(resolveImports).entries,
  };
  const hasMerged = Object.keys(mergedImports).length > 0;

  const existingMapTag = findImportMapTag(result);
  if (!existingMapTag) {
    if (hasMerged) {
      const importMapTag = `<script type="importmap">\n${serializeJsonForScript({ imports: mergedImports })}\n  </script>`;
      result = injectIntoHead(result, importMapTag);
    }
  } else {
    // Merge discovered workspace lib / nulweld.json / consumer npm imports into existing HTML importmap
    // without overriding explicit entries declared in the HTML file, preserving original tag attributes (e.g. nonce),
    // while filtering out forbidden external/scheme URLs from imports & scopes.
    const body = result.slice(existingMapTag.bodyStart, existingMapTag.bodyEnd);
    let parsed = null;
    try {
      parsed = JSON.parse(body);
    } catch {
      // Preserve malformed importmap verbatim
    }
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const { entries: safeExisting, removed: removedFromImports } = sanitizeImportMapEntries(parsed.imports);
      let removedFromScopes = false;
      const nextPayload = {};
      for (const [k, v] of Object.entries(parsed)) {
        if (k === '__proto__' || k === 'constructor' || k === 'prototype' || k === 'imports') continue;
        if (k === 'scopes' && v && typeof v === 'object' && !Array.isArray(v)) {
          const safeScopes = {};
          for (const [scopeKey, scopeMap] of Object.entries(v)) {
            if (scopeKey === '__proto__' || scopeKey === 'constructor' || scopeKey === 'prototype') {
              removedFromScopes = true;
              continue;
            }
            if (isExternalImportMapUrl(scopeKey)) {
              removedFromScopes = true;
              continue;
            }
            const scoped = sanitizeImportMapEntries(scopeMap);
            if (scoped.removed) removedFromScopes = true;
            safeScopes[scopeKey] = scoped.entries;
          }
          nextPayload.scopes = safeScopes;
        } else {
          nextPayload[k] = v;
        }
      }
      if (hasMerged || removedFromImports || removedFromScopes) {
        const combined = { ...mergedImports, ...safeExisting };
        const replacement = `${existingMapTag.openTag}\n${serializeJsonForScript({ ...nextPayload, imports: combined })}\n  ${existingMapTag.closeTag}`;
        result = `${result.slice(0, existingMapTag.start)}${replacement}${result.slice(existingMapTag.end)}`;
      }
    }
  }

  if (!HMR_SENTINEL_RE.test(result)) {
    result = injectBeforeBodyClose(result, HMR_CLIENT_SCRIPT);
  }
  return result;
}
