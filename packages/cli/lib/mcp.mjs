/**
 * Built-in Zero-Dependency Model Context Protocol (MCP) Server (`nulweld mcp`).
 *
 * Exposes version-locked Nulweld docs, UI component & Fluent token lookup,
 * workspace project graph, zero-dep/boundary audit, migration status, live
 * loopback `/__devtools/api/manifest.json` introspection, and opt-in scaffolding
 * over stdio JSON-RPC 2.0 (supporting both newline-delimited and Content-Length
 * framing so Antigravity, Claude Code, Cursor, VS Code, and Codex connect out
 * of the box).
 *
 * Zero external dependencies.
 */

import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import dns from 'node:dns';
import net from 'node:net';
import { CLI_PACKAGE_DIR, CLI_PACKAGES_DIR } from './constants.mjs';
import { loadWorkspace, resolveProjectOrDir } from './workspace.mjs';
import { buildProjectGraph } from './graph.mjs';
import { computeAffectedProjects } from './affected.mjs';
import { auditProject } from './audit.mjs';
import { dbStatus } from './db.mjs';
import { generateProject } from './generate.mjs';
import { getNulweldVersion } from './terminal.mjs';
import { findWorkspaceRoot, isPathInside, validateSafeDiskPath } from './utils.mjs';

const SUPPORTED_PROTOCOL_VERSIONS = new Set(['2025-03-26', '2024-11-05']);
const DEFAULT_PROTOCOL_VERSION = '2024-11-05';
const MAX_MESSAGE_BYTES = 4 * 1024 * 1024; // 4 MB
const MAX_HEADER_BYTES = 8192;
const MAX_INTROSPECT_BYTES = 2 * 1024 * 1024; // 2 MB
const MAX_DOC_CHARS = 32000;

const DOC_TOPICS = Object.freeze(
  Object.assign(Object.create(null), {
    overview: { folder: null, npmName: null, title: 'Nulweld Workspace Overview' },
    web: { folder: 'core', npmName: 'web', title: '@nulweld/web (Signals, VDOM, Class Components, DI, SSR)' },
    core: { folder: 'core', npmName: 'web', title: '@nulweld/web (Signals, VDOM, Class Components, DI, SSR)' },
    router: { folder: 'router', npmName: 'router', title: '@nulweld/router (SPA Router)' },
    i18n: { folder: 'i18n', npmName: 'i18n', title: '@nulweld/i18n (Reactive i18n)' },
    http: { folder: 'http', npmName: 'http', title: '@nulweld/http (Fetch & Typed RPC Client)' },
    schema: { folder: 'schema', npmName: 'schema', title: '@nulweld/schema (Fluent & class-validator DTOs)' },
    orm: { folder: 'orm', npmName: 'orm', title: '@nulweld/orm (Data Mapper ORM, QueryBuilder, Migrations)' },
    server: { folder: 'server', npmName: 'server', title: '@nulweld/server (NestJS-inspired Node 24 Server)' },
    components: { folder: 'components', npmName: 'components', title: '@nulweld/components (38 Fluent Nulweld Components)' },
    ui: { folder: 'components', npmName: 'components', title: '@nulweld/components (38 Fluent Nulweld Components)' },
    styles: { folder: 'styles', npmName: 'styles', title: '@nulweld/styles (775 Fluent Tokens & CSS)' },
    admin: { folder: 'admin', npmName: 'admin', title: '@nulweld/admin (RBAC Admin Panel)' },
    devtools: { folder: 'devtools', npmName: 'devtools', title: '@nulweld/devtools (Live API/ORM/DI Explorer)' },
    cli: { folder: 'cli', npmName: 'cli', title: '@nulweld/cli (Workspace CLI, Compilers, Dev Watcher)' },
  }),
);

const CANONICAL_TOPICS = [
  'overview',
  'web',
  'router',
  'i18n',
  'http',
  'schema',
  'orm',
  'server',
  'components',
  'styles',
  'admin',
  'devtools',
  'cli',
];

function hasAnyEntryOnDisk(diskPath) {
  try {
    fs.lstatSync(diskPath);
    return true;
  } catch {
    return false;
  }
}

function resolveNulweldPackageDir(workspaceRoot, folder, npmName) {
  const candidates = [];
  if (workspaceRoot) {
    if (folder) candidates.push({ dir: path.join(workspaceRoot, 'packages', folder), anchorRoot: workspaceRoot, isWorkspaceAnchored: true });
    if (npmName) candidates.push({ dir: path.join(workspaceRoot, 'node_modules', '@nulweld', npmName), anchorRoot: workspaceRoot, isWorkspaceAnchored: true });
  }
  if (folder) candidates.push({ dir: path.join(CLI_PACKAGES_DIR, folder), anchorRoot: CLI_PACKAGES_DIR, isWorkspaceAnchored: false });
  if (npmName) candidates.push({ dir: path.resolve(CLI_PACKAGE_DIR, '..', npmName), anchorRoot: path.resolve(CLI_PACKAGE_DIR, '..'), isWorkspaceAnchored: false });

  for (const { dir, anchorRoot, isWorkspaceAnchored } of candidates) {
    if (!hasAnyEntryOnDisk(dir)) continue;
    const safeDir = validateSafeDiskPath(anchorRoot, dir);
    if (!safeDir) {
      if (isWorkspaceAnchored) {
        return { pkgDir: null, blocked: true };
      }
      continue;
    }
    try {
      if (fs.existsSync(safeDir) && fs.statSync(safeDir).isDirectory()) {
        return { pkgDir: safeDir, blocked: false };
      }
    } catch {}
  }
  return { pkgDir: null, blocked: false };
}

function readSafeDocFile(anchorRoot, filePath) {
  if (!hasAnyEntryOnDisk(filePath)) return { found: false, blocked: false, content: '' };
  const safePath = validateSafeDiskPath(anchorRoot, filePath);
  if (!safePath) return { found: false, blocked: true, content: '' };
  try {
    if (!fs.statSync(safePath).isFile()) return { found: false, blocked: false, content: '' };
    return { found: true, blocked: false, path: safePath, content: fs.readFileSync(safePath, 'utf8') };
  } catch {
    return { found: false, blocked: false, content: '' };
  }
}

function readPackageDoc(workspaceRoot, topicRaw, { includeTypes = false, query = '' } = {}) {
  const topicKey = String(topicRaw || 'overview').trim().toLowerCase();
  const entry = Object.hasOwn(DOC_TOPICS, topicKey) ? DOC_TOPICS[topicKey] : null;
  if (!entry) {
    return {
      ok: false,
      error: `Unknown topic "${topicRaw}". Available topics: ${CANONICAL_TOPICS.join(', ')}`,
    };
  }

  let content = '';
  let sourcePath = '';

  if (topicKey === 'overview') {
    const candidates = [
      workspaceRoot ? { file: path.join(workspaceRoot, 'AGENTS.md'), anchorRoot: workspaceRoot, isWorkspaceAnchored: true } : null,
      { file: path.resolve(CLI_PACKAGES_DIR, '..', 'AGENTS.md'), anchorRoot: path.resolve(CLI_PACKAGES_DIR, '..'), isWorkspaceAnchored: false },
      { file: path.join(CLI_PACKAGE_DIR, 'AGENTS.md'), anchorRoot: CLI_PACKAGE_DIR, isWorkspaceAnchored: false },
    ].filter(Boolean);
    for (const { file, anchorRoot, isWorkspaceAnchored } of candidates) {
      const readRes = readSafeDocFile(anchorRoot, file);
      if (readRes.blocked) {
        if (isWorkspaceAnchored) {
          return { ok: false, error: 'Refusing documentation path escaping workspace root.' };
        }
        continue;
      }
      if (readRes.found) {
        sourcePath = readRes.path;
        content = readRes.content;
        break;
      }
    }
  } else {
    const resolved = resolveNulweldPackageDir(workspaceRoot, entry.folder, entry.npmName);
    if (resolved.blocked) {
      return {
        ok: false,
        error: `Refusing documentation package directory escaping workspace root for topic "${topicKey}".`,
      };
    }
    const pkgDir = resolved.pkgDir;
    if (!pkgDir) {
      return {
        ok: false,
        error: `Package directory for topic "${topicKey}" not found locally or in node_modules/@nulweld/.`,
      };
    }
    const agentsRead = readSafeDocFile(pkgDir, path.join(pkgDir, 'AGENTS.md'));
    if (agentsRead.blocked) {
      return { ok: false, error: `Refusing documentation file escaping package root for topic "${topicKey}".` };
    }
    if (agentsRead.found) {
      sourcePath = agentsRead.path;
      content = agentsRead.content;
    } else {
      const readmeRead = readSafeDocFile(pkgDir, path.join(pkgDir, 'README.md'));
      if (readmeRead.blocked) {
        return { ok: false, error: `Refusing documentation file escaping package root for topic "${topicKey}".` };
      }
      if (readmeRead.found) {
        sourcePath = readmeRead.path;
        content = readmeRead.content;
      }
    }
    if (includeTypes) {
      const dtsRead = readSafeDocFile(pkgDir, path.join(pkgDir, 'index.d.ts'));
      if (dtsRead.blocked) {
        return { ok: false, error: `Refusing type declaration file escaping package root for topic "${topicKey}".` };
      }
      if (dtsRead.found) {
        content += `\n\n---\n\n## TypeScript Declarations (index.d.ts)\n\n\`\`\`ts\n${dtsRead.content}\n\`\`\`\n`;
      }
    }
  }

  if (!content) {
    return { ok: false, error: `No documentation file found for topic "${topicKey}".` };
  }

  const trimmedQuery = typeof query === 'string' ? query.trim().toLowerCase() : '';
  if (trimmedQuery) {
    const lines = content.split(/\r?\n/);
    const matched = [];
    for (let i = 0; i < lines.length; i++) {
      if (lines[i].toLowerCase().includes(trimmedQuery)) {
        const start = Math.max(0, i - 2);
        const end = Math.min(lines.length - 1, i + 4);
        matched.push(`--- L${start + 1}-L${end + 1} ---\n` + lines.slice(start, end + 1).join('\n'));
      }
    }
    content =
      matched.length > 0
        ? matched.join('\n\n')
        : `No lines matching "${query}" found in ${topicKey} docs.`;
  }

  let truncated = false;
  if (content.length > MAX_DOC_CHARS) {
    content = content.slice(0, MAX_DOC_CHARS) + '\n\n...[truncated; narrow with `query`]';
    truncated = true;
  }

  return {
    ok: true,
    topic: topicKey,
    title: entry.title,
    source: sourcePath ? path.basename(sourcePath) : null,
    truncated,
    content,
  };
}

function skipDtsString(src, pos) {
  const quote = src[pos];
  pos++;
  while (pos < src.length) {
    const ch = src[pos];
    if (ch === '\\') {
      pos += 2;
      continue;
    }
    pos++;
    if (ch === quote) break;
  }
  return pos;
}

function skipDtsTrivia(src, pos) {
  while (pos < src.length) {
    const ch = src[pos];
    if (
      ch === ' ' ||
      ch === '\t' ||
      ch === '\r' ||
      ch === '\n' ||
      ch === '\f' ||
      ch === '\v' ||
      ch === '\u2028' ||
      ch === '\u2029' ||
      ch === '\u00a0' ||
      ch === '\ufeff'
    ) {
      pos++;
      continue;
    }
    if (ch === '/' && src[pos + 1] === '/') {
      pos += 2;
      while (
        pos < src.length &&
        src[pos] !== '\n' &&
        src[pos] !== '\r' &&
        src[pos] !== '\u2028' &&
        src[pos] !== '\u2029'
      ) {
        pos++;
      }
      continue;
    }
    if (ch === '/' && src[pos + 1] === '*') {
      pos += 2;
      while (pos < src.length && !(src[pos] === '*' && src[pos + 1] === '/')) pos++;
      if (pos < src.length) pos += 2;
      continue;
    }
    break;
  }
  return pos;
}

function skipDtsBalanced(src, pos, openCh, closeCh) {
  if (src[pos] !== openCh) return -1;
  let depth = 1;
  pos++;
  while (pos < src.length && depth > 0) {
    const ch = src[pos];
    if (ch === "'" || ch === '"' || ch === '`') {
      pos = skipDtsString(src, pos);
      continue;
    }
    if (ch === '/' && (src[pos + 1] === '/' || src[pos + 1] === '*')) {
      pos = skipDtsTrivia(src, pos);
      continue;
    }
    if (openCh === '<' && ch === '=' && src[pos + 1] === '>') {
      pos += 2;
      continue;
    }
    if (ch === openCh) depth++;
    else if (ch === closeCh) depth--;
    pos++;
  }
  return depth === 0 ? pos : -1;
}

function readDtsIdent(src, pos) {
  const start = pos;
  if (pos < src.length && /[A-Za-z_$]/.test(src[pos])) {
    pos++;
    while (pos < src.length && /[A-Za-z0-9_$]/.test(src[pos])) pos++;
  }
  return { value: src.slice(start, pos), next: pos };
}

function extractTopLevelInterfaceProps(body) {
  const props = [];
  let pos = 0;
  const len = body.length;

  while (pos < len) {
    pos = skipDtsTrivia(body, pos);
    while (pos < len && (body[pos] === ';' || body[pos] === ',')) {
      pos++;
      pos = skipDtsTrivia(body, pos);
    }
    if (pos >= len) break;

    // Skip index signatures (`[key: string]: any`) and call signatures (`(...): ...`)
    if (body[pos] !== '[' && body[pos] !== '(') {
      let scan = pos;
      let ident = readDtsIdent(body, scan);
      if (ident.value === 'readonly') {
        const afterRo = skipDtsTrivia(body, ident.next);
        if (afterRo > ident.next && body[afterRo] !== ':' && body[afterRo] !== '?') {
          scan = afterRo;
          ident = readDtsIdent(body, scan);
        }
      }

      let propName = null;
      let afterName = scan;
      if (ident.value) {
        propName = ident.value;
        afterName = ident.next;
      } else if (body[scan] === "'" || body[scan] === '"') {
        const strEnd = skipDtsString(body, scan);
        propName = body.slice(scan + 1, strEnd - 1);
        afterName = strEnd;
      }

      if (propName) {
        let p = skipDtsTrivia(body, afterName);
        if (body[p] === '?') {
          p = skipDtsTrivia(body, p + 1);
        }
        const isConstructSig = propName === 'new' && (body[p] === '(' || body[p] === '<');
        if (!isConstructSig && (body[p] === ':' || body[p] === '(' || body[p] === '<')) {
          props.push(propName);
          pos = p;
        }
      }
    }

    // Advance past the remainder of this member only terminating at nesting depth 0
    let braceDepth = 0;
    let parenDepth = 0;
    let bracketDepth = 0;
    let angleDepth = 0;
    let lastNonWs = '';

    while (pos < len) {
      const ch = body[pos];
      if (ch === "'" || ch === '"' || ch === '`') {
        pos = skipDtsString(body, pos);
        lastNonWs = 'str';
        continue;
      }
      if (ch === '/' && (body[pos + 1] === '/' || body[pos + 1] === '*')) {
        pos = skipDtsTrivia(body, pos);
        continue;
      }
      if (ch === '=' && body[pos + 1] === '>') {
        pos += 2;
        lastNonWs = '=>';
        continue;
      }
      if (ch === '{') {
        braceDepth++;
        pos++;
        lastNonWs = '{';
        continue;
      }
      if (ch === '}') {
        if (braceDepth > 0) braceDepth--;
        pos++;
        lastNonWs = '}';
        continue;
      }
      if (ch === '(') {
        parenDepth++;
        pos++;
        lastNonWs = '(';
        continue;
      }
      if (ch === ')') {
        if (parenDepth > 0) parenDepth--;
        pos++;
        lastNonWs = ')';
        continue;
      }
      if (ch === '[') {
        bracketDepth++;
        pos++;
        lastNonWs = '[';
        continue;
      }
      if (ch === ']') {
        if (bracketDepth > 0) bracketDepth--;
        pos++;
        lastNonWs = ']';
        continue;
      }
      if (ch === '<') {
        angleDepth++;
        pos++;
        lastNonWs = '<';
        continue;
      }
      if (ch === '>') {
        if (angleDepth > 0) angleDepth--;
        pos++;
        lastNonWs = '>';
        continue;
      }

      const atTop = braceDepth === 0 && parenDepth === 0 && bracketDepth === 0 && angleDepth === 0;
      if (atTop && (ch === ';' || ch === ',')) {
        pos++;
        break;
      }
      if (atTop && ch === '\n') {
        const nextPos = skipDtsTrivia(body, pos + 1);
        const rest = body.slice(nextPos);
        const continues =
          lastNonWs === ':' ||
          lastNonWs === '|' ||
          lastNonWs === '&' ||
          lastNonWs === '=>' ||
          lastNonWs === '=' ||
          lastNonWs === '?' ||
          /^(?:\||&|=>|:|\?)/.test(rest);
        if (
          !continues &&
          /^(?:(?:readonly\s+)?[A-Za-z_$][A-Za-z0-9_$]*\s*\??\s*(?::|\(|<)|\[)/.test(rest)
        ) {
          pos = nextPos;
          break;
        }
      }
      if (!/\s/.test(ch)) {
        lastNonWs = ch;
      }
      pos++;
    }
  }

  return props;
}

function extractUiInterfaceProps(dts) {
  const propsByName = new Map();
  const len = dts.length;
  let pos = 0;

  while (pos < len) {
    const ch = dts[pos];
    if (ch === "'" || ch === '"' || ch === '`') {
      pos = skipDtsString(dts, pos);
      continue;
    }
    if (ch === '/' && (dts[pos + 1] === '/' || dts[pos + 1] === '*')) {
      pos = skipDtsTrivia(dts, pos);
      continue;
    }
    if (/[A-Za-z_$]/.test(ch)) {
      const kw = readDtsIdent(dts, pos);
      pos = kw.next;
      if (kw.value !== 'export') continue;

      let p = skipDtsTrivia(dts, pos);
      const kw2 = readDtsIdent(dts, p);
      if (kw2.value !== 'interface') continue;

      p = skipDtsTrivia(dts, kw2.next);
      const ifaceIdent = readDtsIdent(dts, p);
      if (!/^(?:Rc|Nc)[A-Za-z0-9_]+Props$/.test(ifaceIdent.value)) continue;

      p = skipDtsTrivia(dts, ifaceIdent.next);
      if (dts[p] === '<') {
        const afterGeneric = skipDtsBalanced(dts, p, '<', '>');
        if (afterGeneric === -1) continue;
        p = skipDtsTrivia(dts, afterGeneric);
      }

      let angleDepth = 0;
      let parenDepth = 0;
      let bracketDepth = 0;
      while (p < len) {
        const c = dts[p];
        if (c === "'" || c === '"' || c === '`') {
          p = skipDtsString(dts, p);
          continue;
        }
        if (c === '/' && (dts[p + 1] === '/' || dts[p + 1] === '*')) {
          p = skipDtsTrivia(dts, p);
          continue;
        }
        if (c === '=' && dts[p + 1] === '>') {
          p += 2;
          continue;
        }
        if (c === '<') angleDepth++;
        else if (c === '>' && angleDepth > 0) angleDepth--;
        else if (c === '(') parenDepth++;
        else if (c === ')' && parenDepth > 0) parenDepth--;
        else if (c === '[') bracketDepth++;
        else if (c === ']' && bracketDepth > 0) bracketDepth--;
        else if ((c === '{' || c === ';') && angleDepth === 0 && parenDepth === 0 && bracketDepth === 0) {
          break;
        }
        p++;
      }

      if (dts[p] !== '{') continue;
      const bodyEnd = skipDtsBalanced(dts, p, '{', '}');
      if (bodyEnd === -1) continue;

      const body = dts.slice(p + 1, bodyEnd - 1);
      propsByName.set(ifaceIdent.value, extractTopLevelInterfaceProps(body));
      pos = bodyEnd;
      continue;
    }
    pos++;
  }

  return propsByName;
}

function parseUiComponentsAndTokens(workspaceRoot, { query = '', kind = 'all', limit = 60 } = {}) {
  const q = typeof query === 'string' ? query.trim().toLowerCase() : '';
  const maxItems = Math.max(1, Math.min(200, Number.isFinite(Number(limit)) ? Number(limit) : 60));
  const result = { query: q || null, components: [], tokens: [], totals: { components: 0, tokens: 0 } };

  if (kind === 'all' || kind === 'components') {
    const uiResolved = resolveNulweldPackageDir(workspaceRoot, 'components', 'components');
    const uiDir = uiResolved.pkgDir;
    if (uiDir) {
      const dtsRead = readSafeDocFile(uiDir, path.join(uiDir, 'index.d.ts'));
      if (dtsRead.found) {
        const dts = dtsRead.content;
        const propsByName = extractUiInterfaceProps(dts);

        const compNames = new Set();
        const compRe = /export\s+(?:declare\s+)?(?:const|function|class)\s+(Nc[A-Za-z0-9_]+)\b/g;
        let m;
        while ((m = compRe.exec(dts)) !== null) {
          compNames.add(m[1]);
        }

        const allComponents = [...compNames]
          .sort((a, b) => a.localeCompare(b))
          .map((name) => ({
            name,
            props: propsByName.get(`${name}Props`) || [],
          }));

        result.totals.components = allComponents.length;
        const filtered = q
          ? allComponents.filter(
              (c) =>
                c.name.toLowerCase().includes(q) ||
                c.props.some((p) => p.toLowerCase().includes(q)),
            )
          : allComponents;
        result.components = filtered.slice(0, maxItems);
      }
    }
  }

  if (kind === 'all' || kind === 'tokens') {
    const stylesResolved = resolveNulweldPackageDir(workspaceRoot, 'styles', 'styles');
    const stylesDir = stylesResolved.pkgDir;
    if (stylesDir) {
      const tokensRead = readSafeDocFile(stylesDir, path.join(stylesDir, 'tokens.css'));
      if (tokensRead.found) {
        const css = tokensRead.content;
        const tokenMap = new Map();
        const darkIdx = css.indexOf('.nc-theme-dark');
        const lightChunk = darkIdx !== -1 ? css.slice(0, darkIdx) : css;
        const darkChunk = darkIdx !== -1 ? css.slice(darkIdx) : '';

        const tokenRe = /(--[a-zA-Z0-9_-]+)\s*:\s*([^;}\r\n]+);/g;
        let m;
        while ((m = tokenRe.exec(lightChunk)) !== null) {
          tokenMap.set(m[1], { name: m[1], light: m[2].trim(), dark: null });
        }
        while ((m = tokenRe.exec(darkChunk)) !== null) {
          const prev = tokenMap.get(m[1]) || { name: m[1], light: null, dark: null };
          prev.dark = m[2].trim();
          tokenMap.set(m[1], prev);
        }

        const allTokens = [...tokenMap.values()].sort((a, b) => a.name.localeCompare(b.name));
        result.totals.tokens = allTokens.length;
        const filtered = q
          ? allTokens.filter(
              (t) =>
                t.name.toLowerCase().includes(q) ||
                (t.light && t.light.toLowerCase().includes(q)) ||
                (t.dark && t.dark.toLowerCase().includes(q)),
            )
          : allTokens;
        result.tokens = filtered.slice(0, maxItems);
      }
    }
  }

  return result;
}

function isLoopbackIp(address) {
  if (typeof address !== 'string') return false;
  const ip = address.trim().toLowerCase();
  if (net.isIPv4(ip)) {
    return ip.startsWith('127.');
  }
  if (net.isIPv6(ip)) {
    if (ip === '::1' || ip === '0:0:0:0:0:0:0:1') return true;
    if (ip.startsWith('::ffff:')) {
      const mapped = ip.slice('::ffff:'.length);
      return net.isIPv4(mapped) && mapped.startsWith('127.');
    }
  }
  return false;
}

function assertLoopbackDevtoolsUrl(rawUrl, devtoolsPath = '/__devtools') {
  const input = typeof rawUrl === 'string' && rawUrl.trim() ? rawUrl.trim() : 'http://127.0.0.1:3000';
  let parsed;
  try {
    parsed = new URL(input);
  } catch {
    throw new Error(`Invalid URL "${input}". Expected a loopback HTTP URL such as http://127.0.0.1:3000.`);
  }
  if (parsed.protocol !== 'http:') {
    throw new Error('nulweld_live_introspect only permits plain loopback http:// URLs.');
  }
  if (parsed.username || parsed.password) {
    throw new Error('Credentials are not allowed in loopback introspection URLs.');
  }
  const host = parsed.hostname.toLowerCase();
  const bareHost = host.replace(/^\[|\]$/g, '');
  const isLoopback = bareHost === 'localhost' || isLoopbackIp(bareHost);
  if (!isLoopback) {
    throw new Error(
      `Refusing non-loopback host "${parsed.hostname}". nulweld_live_introspect only queries localhost / 127.0.0.1 / [::1].`,
    );
  }

  const rawPrefix = devtoolsPath === undefined || devtoolsPath === null ? '/__devtools' : String(devtoolsPath);
  if (/[\\?#%\x00-\x1f\x7f\s]/.test(rawPrefix)) {
    throw new Error(`Invalid DevTools path "${devtoolsPath}": control characters, backslashes, query/hash, and percent-encoding are not allowed.`);
  }
  const trimmed = rawPrefix.replace(/^\/+|\/+$/g, '');
  const segments = trimmed ? trimmed.split('/') : [];
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..' || !/^[a-zA-Z0-9._-]+$/.test(seg)) {
      throw new Error(`Invalid DevTools path segment "${seg}" in "${devtoolsPath}".`);
    }
  }
  const prefix = segments.length > 0 ? '/' + segments.join('/') : '';
  const finalUrl = new URL(`${prefix}/api/manifest.json`, parsed.origin);
  if (
    finalUrl.origin !== parsed.origin ||
    finalUrl.protocol !== 'http:' ||
    finalUrl.search !== '' ||
    finalUrl.hash !== '' ||
    !finalUrl.pathname.endsWith('/api/manifest.json')
  ) {
    throw new Error(`Refusing rewritten DevTools URL "${finalUrl.href}".`);
  }
  return finalUrl;
}

function fetchLoopbackJson(targetUrl, { bearerToken = null, timeoutMs = 5000 } = {}) {
  return new Promise((resolve, reject) => {
    const headers = { Accept: 'application/json' };
    if (typeof bearerToken === 'string') {
      const trimmedToken = bearerToken.trim();
      if (trimmedToken) {
        if (/[\r\n\x00-\x1f\x7f]/.test(trimmedToken)) {
          reject(new Error('Invalid bearerToken: control characters and newlines are not allowed.'));
          return;
        }
        headers.Authorization = /^Bearer\s+/i.test(trimmedToken)
          ? trimmedToken
          : `Bearer ${trimmedToken}`;
      }
    }

    const hostname = targetUrl.hostname.replace(/^\[|\]$/g, '');
    const lookup =
      hostname.toLowerCase() === 'localhost'
        ? (host, opts, cb) => {
            const callback = typeof opts === 'function' ? opts : cb;
            const lookupOpts = typeof opts === 'function' ? {} : opts;
            dns.lookup(host, lookupOpts, (err, address, family) => {
              if (err) return callback(err);
              if (Array.isArray(address)) {
                const safe = address.filter((entry) => isLoopbackIp(entry.address));
                if (safe.length === 0) {
                  return callback(new Error(`Refusing non-loopback DNS resolution for "${host}".`));
                }
                return callback(null, safe);
              }
              if (!isLoopbackIp(address)) {
                return callback(new Error(`Refusing non-loopback DNS resolution "${address}" for "${host}".`));
              }
              return callback(null, address, family);
            });
          }
        : undefined;

    const req = http.request(
      {
        hostname,
        port: targetUrl.port ? Number(targetUrl.port) : 80,
        path: targetUrl.pathname,
        method: 'GET',
        headers,
        ...(lookup ? { lookup } : {}),
      },
      (res) => {
        if (res.statusCode && res.statusCode >= 300 && res.statusCode < 400) {
          res.resume();
          reject(new Error(`Refusing redirect (${res.statusCode}) from ${targetUrl.href}`));
          return;
        }
        const chunks = [];
        let total = 0;
        res.on('data', (chunk) => {
          total += chunk.length;
          if (total > MAX_INTROSPECT_BYTES) {
            req.destroy(new Error(`Introspection payload exceeded ${MAX_INTROSPECT_BYTES} byte limit.`));
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          if (!res.statusCode || res.statusCode < 200 || res.statusCode >= 300) {
            reject(new Error(`DevTools manifest returned HTTP ${res.statusCode}: ${text.slice(0, 300)}`));
            return;
          }
          try {
            resolve(JSON.parse(text));
          } catch (err) {
            reject(new Error(`Invalid JSON from ${targetUrl.href}: ${err.message}`));
          }
        });
        res.on('error', reject);
      },
    );

    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error(`Timed out after ${timeoutMs}ms connecting to ${targetUrl.href}`));
    });
    req.on('error', reject);
    req.end();
  });
}

const TOOL_DEFINITIONS = [
  {
    name: 'nulweld_workspace_graph',
    description:
      'Returns the Nulweld workspace layout, all apps/libs, tags, runtime boundaries, dependency edges, and optional git-affected projects as structured JSON.',
    inputSchema: {
      type: 'object',
      properties: {
        affected: { type: 'boolean', description: 'Include git-affected projects list.' },
        base: { type: 'string', description: 'Optional git base ref for affected calculation.' },
        head: { type: 'string', description: 'Optional git head ref (default HEAD).' },
      },
    },
  },
  {
    name: 'nulweld_docs',
    description:
      'Offline, version-locked API documentation lookup for any @nulweld/* package (reads packaged AGENTS.md and optional index.d.ts). Use this instead of guessing APIs.',
    inputSchema: {
      type: 'object',
      properties: {
        topic: {
          type: 'string',
          enum: CANONICAL_TOPICS,
          description: 'Package or documentation topic to read (default: overview).',
        },
        includeTypes: {
          type: 'boolean',
          description: 'Include full index.d.ts declarations alongside AGENTS.md.',
        },
        query: {
          type: 'string',
          description: 'Optional case-insensitive substring filter returning matching sections with context.',
        },
      },
    },
  },
  {
    name: 'nulweld_ui_tokens',
    description:
      'Search all 38 @nulweld/components Nulweld Components (Nc*, with exact prop names from index.d.ts) and all 775 @nulweld/styles CSS custom property tokens (Light & Dark values).',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Substring filter for component names, props, or CSS token names/values.' },
        kind: { type: 'string', enum: ['all', 'components', 'tokens'], description: 'What to search (default: all).' },
        limit: { type: 'number', description: 'Max entries per section (1-200, default 60).' },
      },
    },
  },
  {
    name: 'nulweld_audit',
    description:
      'Runs the zero-dependency, security, token, and workspace module boundary auditor and returns structured JSON violations with remediation hints.',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: 'Optional workspace project name to scope the audit.' },
        dir: { type: 'string', description: 'Optional relative directory inside the workspace root.' },
      },
    },
  },
  {
    name: 'nulweld_db_status',
    description:
      'Checks @nulweld/orm migration status (applied vs pending migrations) for the workspace or a specified ORM config file. Executes workspace ORM config/migration code and initializes the database connection, so it requires starting the MCP server with `--allow-write`.',
    annotations: { readOnlyHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        config: { type: 'string', description: 'Optional relative path to ORM config file.' },
      },
    },
  },
  {
    name: 'nulweld_live_introspect',
    description:
      'Queries a running local Nulweld server DevTools manifest (loopback http://localhost|127.0.0.1 only) to inspect live routes, validation schemas, ORM entities/relations, and DI module graph.',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'Loopback base URL (default: http://127.0.0.1:3000).' },
        path: { type: 'string', description: 'DevTools mount path (default: /__devtools).' },
        section: {
          type: 'string',
          enum: ['all', 'meta', 'routes', 'orm', 'di'],
          description: 'Manifest section to return (default: all).',
        },
        bearerToken: { type: 'string', description: 'Optional Bearer token if DevTools manifest requires auth.' },
      },
    },
  },
  {
    name: 'nulweld_generate',
    description:
      'Scaffolds a Nulweld app, lib, or full-stack CRUD resource. Runs in safe dry-run mode unless `apply: true` is passed AND the MCP server was started with `--allow-write`.',
    inputSchema: {
      type: 'object',
      properties: {
        generator: { type: 'string', enum: ['app', 'lib', 'resource'], description: 'Generator type.' },
        name: { type: 'string', description: 'Project or resource name (e.g. "invoices").' },
        type: { type: 'string', enum: ['frontend', 'backend', 'fullstack'], description: 'App type when generator="app".' },
        render: { type: 'string', enum: ['spa', 'ssr', 'api-only'], description: 'Render mode for fullstack apps.' },
        runtime: { type: 'string', enum: ['isomorphic', 'browser', 'node'], description: 'Runtime when generator="lib".' },
        project: { type: 'string', description: 'Target backend project name when generator="resource".' },
        shared: { type: 'string', description: 'Optional shared isomorphic lib name when generator="resource".' },
        apply: { type: 'boolean', description: 'Write files to disk (requires server `--allow-write`; default false = dry-run).' },
      },
      required: ['generator', 'name'],
    },
  },
];

function jsonToolResult(data, isError = false) {
  return {
    content: [{ type: 'text', text: typeof data === 'string' ? data : JSON.stringify(data, null, 2) }],
    ...(isError ? { isError: true } : {}),
  };
}

function serializeGraphDependencies(dependencies) {
  const out = {};
  for (const [key, val] of Object.entries(dependencies || {})) {
    out[key] = Array.isArray(val) ? [...val].sort() : val instanceof Set ? [...val].sort() : [];
  }
  return out;
}

/**
 * Creates an in-process JSON-RPC 2.0 handler for Nulweld MCP requests.
 */
export function createNulweldMcpHandler({ cwd = process.cwd(), allowWrite = false } = {}) {
  const baseDir = path.resolve(cwd);

  function getWorkspace() {
    const detectedRoot = findWorkspaceRoot(baseDir);
    const effectiveRoot = isPathInside(detectedRoot, baseDir) ? detectedRoot : baseDir;
    return loadWorkspace(baseDir, { rootDir: effectiveRoot });
  }

  async function callTool(name, rawArgs) {
    const args = rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs) ? rawArgs : {};

    switch (name) {
      case 'nulweld_workspace_graph': {
        const ws = getWorkspace();
        const graph = buildProjectGraph(ws);
        const payload = {
          rootDir: ws.rootDir,
          isWorkspace: ws.isWorkspace,
          scope: ws.scope,
          boundaries: ws.boundaries,
          projects: ws.projectList.map((p) => ({
            name: p.name,
            projectType: p.projectType,
            runtime: p.runtime,
            root: p.rootRel,
            importPath: p.importPath || null,
            tags: p.tags,
            targets: Object.keys(p.targets || {}),
            ssr: p.ssr ? { project: p.ssr.project, entry: p.ssr.entry } : null,
          })),
          dependencies: serializeGraphDependencies(graph.dependencies),
          edges: graph.edges || [],
        };
        if (args.affected) {
          payload.affected = computeAffectedProjects(ws, graph, {
            base: typeof args.base === 'string' ? args.base : null,
            head: typeof args.head === 'string' ? args.head : 'HEAD',
          });
        }
        return jsonToolResult(payload);
      }

      case 'nulweld_docs': {
        const ws = getWorkspace();
        const doc = readPackageDoc(ws.rootDir, args.topic || 'overview', {
          includeTypes: Boolean(args.includeTypes),
          query: typeof args.query === 'string' ? args.query : '',
        });
        if (!doc.ok) return jsonToolResult({ error: doc.error }, true);
        return jsonToolResult(doc);
      }

      case 'nulweld_ui_tokens': {
        const ws = getWorkspace();
        const data = parseUiComponentsAndTokens(ws.rootDir, {
          query: typeof args.query === 'string' ? args.query : '',
          kind: ['all', 'components', 'tokens'].includes(args.kind) ? args.kind : 'all',
          limit: args.limit,
        });
        return jsonToolResult(data);
      }

      case 'nulweld_audit': {
        const ws = getWorkspace();
        let dir = ws.rootDir;
        let projectName = null;
        if (typeof args.project === 'string' && args.project.trim()) {
          const resolved = resolveProjectOrDir(ws, args.project.trim(), ws.rootDir);
          if (resolved.kind !== 'project') {
            return jsonToolResult({ error: `Unknown workspace project "${args.project}".` }, true);
          }
          dir = resolved.dir;
          projectName = resolved.project.name;
        } else if (typeof args.dir === 'string' && args.dir.trim()) {
          const candidate = path.resolve(ws.rootDir, args.dir.trim());
          const safe = validateSafeDiskPath(ws.rootDir, candidate);
          if (!safe) {
            return jsonToolResult({ error: `Refusing directory escaping workspace root: "${args.dir}".` }, true);
          }
          dir = safe;
        }
        const res = auditProject({ dir, projectName, workspace: ws, silent: true });
        return jsonToolResult({
          ok: res.ok,
          filesScanned: res.filesScanned,
          manifestsChecked: res.manifestsChecked,
          violationCount: res.violations.length,
          violations: res.violations,
        });
      }

      case 'nulweld_db_status': {
        if (!allowWrite) {
          return jsonToolResult(
            {
              error:
                'nulweld_db_status executes workspace ORM config/migration code and initializes the database, so it is disabled in read-only MCP mode. Start the server with `nulweld mcp --allow-write` or run `nulweld db:status --json` in your shell.',
            },
            true,
          );
        }
        const ws = getWorkspace();
        let configPath = null;
        if (typeof args.config === 'string' && args.config.trim()) {
          const safe = validateSafeDiskPath(ws.rootDir, path.resolve(ws.rootDir, args.config.trim()));
          if (!safe) {
            return jsonToolResult({ error: `Refusing config path escaping workspace root: "${args.config}".` }, true);
          }
          configPath = safe;
        }
        const status = await dbStatus({
          config: configPath,
          cwd: ws.rootDir,
          workspaceRoot: ws.rootDir,
          silent: true,
        });
        return jsonToolResult({
          appliedCount: status.applied.length,
          pendingCount: status.pending.length,
          applied: status.applied,
          pending: status.pending,
        });
      }

      case 'nulweld_live_introspect': {
        const targetUrl = assertLoopbackDevtoolsUrl(args.url, args.path);
        const manifest = await fetchLoopbackJson(targetUrl, {
          bearerToken: typeof args.bearerToken === 'string' ? args.bearerToken : null,
        });
        const section = ['all', 'meta', 'routes', 'orm', 'di'].includes(args.section) ? args.section : 'all';
        if (section === 'all') {
          return jsonToolResult({ url: targetUrl.href, manifest });
        }
        return jsonToolResult({
          url: targetUrl.href,
          section,
          data: manifest?.[section] ?? null,
        });
      }

      case 'nulweld_generate': {
        const ws = getWorkspace();
        const shouldApply = args.apply === true;
        if (shouldApply && !allowWrite) {
          return jsonToolResult(
            {
              error:
                'File writes are disabled in read-only MCP mode. Start the server with `nulweld mcp --allow-write` or run `nulweld g ...` in your shell.',
            },
            true,
          );
        }
        const res = await generateProject({
          generator: args.generator,
          name: args.name,
          appType: typeof args.type === 'string' ? args.type : 'frontend',
          render: typeof args.render === 'string' ? args.render : 'spa',
          runtime: typeof args.runtime === 'string' ? args.runtime : 'isomorphic',
          project: typeof args.project === 'string' ? args.project : null,
          shared: typeof args.shared === 'string' ? args.shared : null,
          dir: ws.rootDir,
          dryRun: !shouldApply,
          silent: true,
        });
        return jsonToolResult({
          dryRun: !shouldApply,
          ...res,
        });
      }

      default:
        return jsonToolResult({ error: `Unknown tool "${name}".` }, true);
    }
  }

  async function handleMessage(msg) {
    if (!msg || typeof msg !== 'object' || Array.isArray(msg) || msg.jsonrpc !== '2.0') {
      return {
        jsonrpc: '2.0',
        id: msg && typeof msg === 'object' && !Array.isArray(msg) && msg.id !== undefined ? msg.id : null,
        error: { code: -32600, message: 'Invalid JSON-RPC 2.0 request.' },
      };
    }

    const { id, method, params } = msg;
    if (typeof method !== 'string' || !method) {
      return {
        jsonrpc: '2.0',
        id: id !== undefined ? id : null,
        error: { code: -32600, message: 'Invalid JSON-RPC 2.0 request: "method" must be a non-empty string.' },
      };
    }

    const isNotification = id === undefined;

    if (method === 'notifications/initialized' || method === 'notifications/cancelled') {
      return null;
    }

    const finalize = (payload) => (isNotification ? null : payload);

    try {
      switch (method) {
        case 'initialize': {
          const clientVer = typeof params?.protocolVersion === 'string' ? params.protocolVersion : '';
          const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.has(clientVer)
            ? clientVer
            : DEFAULT_PROTOCOL_VERSION;
          return finalize({
            jsonrpc: '2.0',
            id,
            result: {
              protocolVersion,
              capabilities: {
                tools: { listChanged: false },
                resources: { listChanged: false },
              },
              serverInfo: {
                name: 'nulweld-mcp',
                version: getNulweldVersion(),
              },
              instructions:
                'Nulweld local workspace MCP server. Use nulweld_docs and nulweld_ui_tokens before writing Nulweld code, nulweld_workspace_graph to inspect projects, nulweld_live_introspect for running DevTools metadata, and nulweld_audit to verify zero-dep and runtime boundaries.',
            },
          });
        }

        case 'ping':
          return finalize({ jsonrpc: '2.0', id, result: {} });

        case 'tools/list':
          return finalize({ jsonrpc: '2.0', id, result: { tools: TOOL_DEFINITIONS } });

        case 'tools/call': {
          const toolName = params?.name;
          if (typeof toolName !== 'string' || !toolName) {
            return finalize({
              jsonrpc: '2.0',
              id,
              error: { code: -32602, message: 'Missing required parameter "name".' },
            });
          }
          const result = await callTool(toolName, params?.arguments);
          return finalize({ jsonrpc: '2.0', id, result });
        }

        case 'resources/list': {
          const resources = [
            {
              uri: 'nulweld://workspace/graph',
              name: 'Workspace Project Graph',
              description: 'JSON graph of all apps, libs, boundaries, and dependencies in this Nulweld workspace.',
              mimeType: 'application/json',
            },
            ...CANONICAL_TOPICS.map((t) => ({
              uri: `nulweld://docs/${t}`,
              name: `Nulweld Docs: ${t}`,
              description: DOC_TOPICS[t].title,
              mimeType: 'text/markdown',
            })),
          ];
          return finalize({ jsonrpc: '2.0', id, result: { resources } });
        }

        case 'resources/read': {
          const uri = typeof params?.uri === 'string' ? params.uri : '';
          if (uri === 'nulweld://workspace/graph') {
            const ws = getWorkspace();
            const graph = buildProjectGraph(ws);
            return finalize({
              jsonrpc: '2.0',
              id,
              result: {
                contents: [
                  {
                    uri,
                    mimeType: 'application/json',
                    text: JSON.stringify(
                      {
                        rootDir: ws.rootDir,
                        scope: ws.scope,
                        projects: ws.projectList.map((p) => p.name),
                        dependencies: serializeGraphDependencies(graph.dependencies),
                        edges: graph.edges || [],
                      },
                      null,
                      2,
                    ),
                  },
                ],
              },
            });
          }
          if (uri.startsWith('nulweld://docs/')) {
            const topic = uri.slice('nulweld://docs/'.length);
            const ws = getWorkspace();
            const doc = readPackageDoc(ws.rootDir, topic);
            if (!doc.ok) {
              return finalize({ jsonrpc: '2.0', id, error: { code: -32002, message: doc.error } });
            }
            return finalize({
              jsonrpc: '2.0',
              id,
              result: {
                contents: [{ uri, mimeType: 'text/markdown', text: doc.content }],
              },
            });
          }
          return finalize({
            jsonrpc: '2.0',
            id,
            error: { code: -32002, message: `Unknown resource URI "${uri}".` },
          });
        }

        default:
          return finalize({
            jsonrpc: '2.0',
            id,
            error: { code: -32601, message: `Method not found: "${method}"` },
          });
      }
    } catch (err) {
      if (isNotification) return null;
      if (method === 'tools/call') {
        return {
          jsonrpc: '2.0',
          id,
          result: jsonToolResult({ error: err?.message || String(err) }, true),
        };
      }
      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32603, message: err?.message || String(err) },
      };
    }
  }

  return { handleMessage, callTool, tools: TOOL_DEFINITIONS };
}

/**
 * Starts the stdio MCP JSON-RPC 2.0 server (`nulweld mcp`).
 * Automatically detects and mirrors either newline-delimited JSON or Content-Length framing.
 */
export function startMcpServer({
  cwd = process.cwd(),
  allowWrite = false,
  input = process.stdin,
  output = process.stdout,
} = {}) {
  const handler = createNulweldMcpHandler({ cwd, allowWrite });
  const MAX_PENDING_DISPATCHES = 16;
  const RESUME_DISPATCH_WATERMARK = 8;
  let buffer = Buffer.alloc(0);
  let useContentLengthFraming = false;
  let discardBytesRemaining = 0;
  let pendingDispatches = 0;
  let inputPaused = false;
  let inputEnded = false;
  let closed = false;
  let dispatchChain = Promise.resolve();

  function writeResponse(payload) {
    if (!payload || closed) return;
    try {
      const body = JSON.stringify(payload);
      if (useContentLengthFraming) {
        const byteLen = Buffer.byteLength(body, 'utf8');
        output.write(`Content-Length: ${byteLen}\r\n\r\n${body}`);
      } else {
        output.write(body + '\n');
      }
    } catch {
      // Ignore write errors if client closed stdio stream
    }
  }

  function flushTrailingOnEnd() {
    if (!inputEnded || closed || inputPaused || useContentLengthFraming || buffer.length === 0) return;
    if (buffer.length > MAX_MESSAGE_BYTES) {
      buffer = Buffer.alloc(0);
      writeResponse({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32600, message: 'Message exceeds maximum permitted byte length.' },
      });
      return;
    }
    const rem = buffer.toString('utf8');
    buffer = Buffer.alloc(0);
    enqueueRawJson(rem);
  }

  function enqueueRawJson(raw) {
    pendingDispatches++;
    if (!inputPaused && pendingDispatches >= MAX_PENDING_DISPATCHES && typeof input?.pause === 'function') {
      inputPaused = true;
      input.pause();
    }
    dispatchChain = dispatchChain
      .then(async () => {
        if (closed) return;
        const trimmed = raw.trim();
        if (!trimmed) return;
        let parsed;
        try {
          parsed = JSON.parse(trimmed);
        } catch {
          writeResponse({
            jsonrpc: '2.0',
            id: null,
            error: { code: -32700, message: 'Parse error: invalid JSON.' },
          });
          return;
        }
        const resp = await handler.handleMessage(parsed);
        if (resp) writeResponse(resp);
      })
      .catch(() => {})
      .finally(() => {
        pendingDispatches = Math.max(0, pendingDispatches - 1);
        if (!closed && inputPaused && pendingDispatches < RESUME_DISPATCH_WATERMARK) {
          inputPaused = false;
          if (buffer.length > 0) {
            processBuffer();
          }
          flushTrailingOnEnd();
          if (!inputPaused && !closed && typeof input?.resume === 'function') {
            input.resume();
          }
        }
      });
  }

  function processBuffer() {
    while (buffer.length > 0 && !inputPaused && !closed) {
      if (discardBytesRemaining > 0) {
        if (buffer.length <= discardBytesRemaining) {
          discardBytesRemaining -= buffer.length;
          buffer = Buffer.alloc(0);
          break;
        }
        buffer = buffer.subarray(discardBytesRemaining);
        discardBytesRemaining = 0;
      }

      // Skip leading whitespace before checking framing
      let start = 0;
      while (start < buffer.length && (buffer[start] === 0x20 || buffer[start] === 0x09 || buffer[start] === 0x0d || buffer[start] === 0x0a)) {
        start++;
      }
      if (start > 0) {
        buffer = buffer.subarray(start);
      }
      if (buffer.length === 0) break;

      const firstByte = buffer[0];
      const isJsonStart = firstByte === 0x7b /* '{' */ || firstByte === 0x5b /* '[' */;
      const headSlice = buffer.subarray(0, Math.min(128, buffer.length)).toString('ascii');
      if (useContentLengthFraming || (!isJsonStart && /^[A-Za-z0-9-]+:\s/.test(headSlice))) {
        useContentLengthFraming = true;
        const headerEnd = buffer.indexOf('\r\n\r\n');
        const sepLen = 4;
        if (headerEnd === -1) {
          if (buffer.length > MAX_HEADER_BYTES) {
            buffer = Buffer.alloc(0);
            writeResponse({
              jsonrpc: '2.0',
              id: null,
              error: { code: -32600, message: 'Header block exceeds maximum permitted byte length.' },
            });
          }
          break;
        }
        if (headerEnd > MAX_HEADER_BYTES) {
          buffer = Buffer.alloc(0);
          writeResponse({
            jsonrpc: '2.0',
            id: null,
            error: { code: -32600, message: 'Header block exceeds maximum permitted byte length.' },
          });
          break;
        }
        const headerText = buffer.subarray(0, headerEnd).toString('ascii');
        const lenMatch = /^content-length:\s*(\d+)\s*$/im.exec(headerText);
        if (!lenMatch) {
          buffer = buffer.subarray(headerEnd + sepLen);
          writeResponse({
            jsonrpc: '2.0',
            id: null,
            error: { code: -32600, message: 'Missing Content-Length header.' },
          });
          continue;
        }
        const contentLen = Number(lenMatch[1]);
        if (!Number.isSafeInteger(contentLen) || contentLen < 0) {
          buffer = Buffer.alloc(0);
          writeResponse({
            jsonrpc: '2.0',
            id: null,
            error: { code: -32600, message: 'Invalid Content-Length header.' },
          });
          break;
        }
        if (contentLen > MAX_MESSAGE_BYTES) {
          const afterHeader = buffer.subarray(headerEnd + sepLen);
          writeResponse({
            jsonrpc: '2.0',
            id: null,
            error: { code: -32600, message: 'Message exceeds maximum permitted byte length.' },
          });
          if (afterHeader.length >= contentLen) {
            buffer = afterHeader.subarray(contentLen);
            continue;
          }
          discardBytesRemaining = contentLen - afterHeader.length;
          buffer = Buffer.alloc(0);
          break;
        }
        const totalNeeded = headerEnd + sepLen + contentLen;
        if (buffer.length < totalNeeded) break;
        const bodyBuf = buffer.subarray(headerEnd + sepLen, totalNeeded);
        buffer = buffer.subarray(totalNeeded);
        enqueueRawJson(bodyBuf.toString('utf8'));
      } else {
        const nlIdx = buffer.indexOf(0x0a);
        if (nlIdx === -1) {
          if (buffer.length > MAX_MESSAGE_BYTES) {
            buffer = Buffer.alloc(0);
            writeResponse({
              jsonrpc: '2.0',
              id: null,
              error: { code: -32600, message: 'Message exceeds maximum permitted byte length.' },
            });
          }
          break;
        }
        const lineBuf = buffer.subarray(0, nlIdx);
        buffer = buffer.subarray(nlIdx + 1);
        if (lineBuf.length > MAX_MESSAGE_BYTES) {
          writeResponse({
            jsonrpc: '2.0',
            id: null,
            error: { code: -32600, message: 'Message exceeds maximum permitted byte length.' },
          });
          continue;
        }
        enqueueRawJson(lineBuf.toString('utf8'));
      }
    }
  }

  const onData = (chunk) => {
    if (closed) return;
    let buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
    if (discardBytesRemaining > 0) {
      if (buf.length <= discardBytesRemaining) {
        discardBytesRemaining -= buf.length;
        return;
      }
      buf = buf.subarray(discardBytesRemaining);
      discardBytesRemaining = 0;
    }
    if (buffer.length + buf.length > MAX_MESSAGE_BYTES * 2) {
      buffer = Buffer.alloc(0);
      writeResponse({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32600, message: 'Input buffer limit exceeded.' },
      });
      return;
    }
    buffer = Buffer.concat([buffer, buf]);
    processBuffer();
  };

  const onEnd = () => {
    inputEnded = true;
    flushTrailingOnEnd();
  };

  const onStreamError = () => {
    closed = true;
  };

  if (typeof input?.on === 'function') {
    input.on('data', onData);
    input.on('end', onEnd);
    input.on('error', onStreamError);
  }
  if (typeof output?.on === 'function') {
    output.on('error', onStreamError);
  }
  if (typeof input?.resume === 'function') {
    input.resume();
  }

  return {
    handler,
    close() {
      closed = true;
      if (typeof input?.off === 'function') {
        input.off('data', onData);
        input.off('end', onEnd);
        input.off('error', onStreamError);
      }
      if (typeof output?.off === 'function') {
        output.off('error', onStreamError);
      }
    },
  };
}
