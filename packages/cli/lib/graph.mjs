/**
 * Workspace dependency graph builder, topological sorter, task DAG builder,
 * and `nulweld graph` formatters (`text`, `json`, `mermaid`, `html`).
 * Zero external dependencies.
 */

import fs from 'node:fs';
import path from 'node:path';
import { extractImportSpecifiers, extractRequireSpecifiers } from './lexer.mjs';
import { escapeHtmlAttr, parseHtmlTagAttrs, serializeJsonForScript } from './html.mjs';
import { toPosix, validateSafeDiskPath, walkFiles } from './utils.mjs';
import { findOwningProject, resolveWorkspaceLibSpecifier } from './workspace.mjs';
import { GLYPHS, createStyler, supportsColor } from './terminal.mjs';
import { transformJsx } from '../tsx-compiler.mjs';

const CODE_EXTENSIONS = new Set(['.js', '.mjs', '.cjs', '.ts', '.mts', '.cts', '.tsx', '.jsx']);
const HTML_EXTENSIONS = new Set(['.html', '.htm']);
const STYLE_EXTENSIONS = new Set(['.css', '.scss']);
const WALK_IGNORE_DIRS = new Set(['.git', 'node_modules', 'dist', '.nulweld', 'coverage', '.verify-dist']);
const TOOLING_ONLY_FILES = new Set(['packages/styles/sync-styles.mjs']);
const TEST_OR_SPEC_FILE_RE = /\.(?:test|spec)\.(?:mjs|js|ts|mts|cjs|tsx|jsx)$/i;

function resolveRelativeDiskTarget(fromFile, spec) {
  const base = path.resolve(path.dirname(fromFile), spec);
  if (fs.existsSync(base) && fs.statSync(base).isFile()) {
    return base;
  }
  const probeExts = ['.ts', '.tsx', '.js', '.mjs', '.jsx', '.mts', '.cjs'];
  for (const ext of probeExts) {
    if (fs.existsSync(base + ext) && fs.statSync(base + ext).isFile()) {
      return base + ext;
    }
  }
  if (fs.existsSync(base) && fs.statSync(base).isDirectory()) {
    for (const ext of probeExts) {
      const idx = path.join(base, 'index' + ext);
      if (fs.existsSync(idx) && fs.statSync(idx).isFile()) {
        return idx;
      }
    }
  }
  return base;
}

function resolveOfficialPackageProject(workspace, specifier) {
  if (!specifier.startsWith('@nulweld/')) return null;
  const direct = workspace.libsByImportPath?.[specifier];
  if (direct) return direct;
  // Match subpaths like `@nulweld/server/decorators` or `@nulweld/styles/tokens.css`
  for (const proj of workspace.projectList) {
    if (proj.importPath && specifier.startsWith(`${proj.importPath}/`)) {
      return proj;
    }
  }
  return null;
}

function resolveWebMountTarget(workspace, rawRef) {
  if (typeof rawRef !== 'string') return null;
  const clean = rawRef.split(/[?#]/, 1)[0].trim();
  if (clean.startsWith('/packages/')) {
    const sub = clean.slice('/packages/'.length);
    const disk = validateSafeDiskPath(workspace.packagesDir, path.resolve(workspace.packagesDir, sub));
    if (!disk) return null;
    const proj = findOwningProject(workspace, disk);
    return proj ? { project: proj, diskPath: disk, viaImportPath: true } : null;
  }
  if (clean.startsWith('/libs/')) {
    const sub = clean.slice('/libs/'.length);
    const disk = validateSafeDiskPath(workspace.libsDir, path.resolve(workspace.libsDir, sub));
    if (!disk) return null;
    const proj = findOwningProject(workspace, disk);
    return proj ? { project: proj, diskPath: disk, viaImportPath: true } : null;
  }
  return null;
}

function extractHtmlProjectRefs(html) {
  const refs = [];
  const stripped = html.replace(/<!--[\s\S]*?-->/g, (block) => block.replace(/[^\n]/g, ' '));
  const tagRe = /<(?:link|script)\b([^>]*)>/gi;
  let m;
  while ((m = tagRe.exec(stripped)) !== null) {
    const attrs = parseHtmlTagAttrs(m[1]);
    const ref = attrs.href || attrs.src;
    if (!ref) continue;
    const line = stripped.slice(0, m.index).split('\n').length;
    refs.push({ specifier: ref, line });
  }
  return refs;
}

function stripStyleCommentsPreserveStringsAndUrls(source) {
  let out = '';
  const len = source.length;
  let i = 0;
  while (i < len) {
    const ch = source[i];
    // Preserve quoted strings
    if (ch === '"' || ch === "'") {
      const q = ch;
      out += ch;
      i++;
      while (i < len) {
        const c = source[i++];
        out += c;
        if (c === '\\' && i < len) {
          out += source[i++];
          continue;
        }
        if (c === q) break;
      }
      continue;
    }
    // Preserve url(...) verbatim (including unquoted url(//...) or url(https://...))
    if (
      (ch === 'u' || ch === 'U') &&
      source.slice(i, i + 4).toLowerCase() === 'url(' &&
      (i === 0 || !/[a-zA-Z0-9_-]/.test(source[i - 1]))
    ) {
      out += source.slice(i, i + 4);
      i += 4;
      let depth = 1;
      let q = null;
      while (i < len && depth > 0) {
        const c = source[i++];
        out += c;
        if (q) {
          if (c === '\\' && i < len) out += source[i++];
          else if (c === q) q = null;
        } else if (c === '"' || c === "'") {
          q = c;
        } else if (c === '(') {
          depth++;
        } else if (c === ')') {
          depth--;
        }
      }
      continue;
    }
    // Block comment /* ... */ (preserve newlines)
    if (ch === '/' && source[i + 1] === '*') {
      out += '  ';
      i += 2;
      while (i < len && !(source[i] === '*' && source[i + 1] === '/')) {
        out += source[i] === '\n' ? '\n' : ' ';
        i++;
      }
      if (i < len) {
        out += '  ';
        i += 2;
      }
      continue;
    }
    // Single-line SCSS comment // ...
    if (ch === '/' && source[i + 1] === '/') {
      i += 2;
      while (i < len && source[i] !== '\n') {
        out += ' ';
        i++;
      }
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

function extractStyleProjectRefs(source) {
  const refs = [];
  const cleaned = stripStyleCommentsPreserveStringsAndUrls(source);

  // 1. @use / @forward / @import (including comma-separated `@import 'a', 'b';`)
  const atRe = /@(use|forward|import)\s+([^;{}\n]+)/gi;
  let m;
  while ((m = atRe.exec(cleaned)) !== null) {
    const stmt = m[2];
    const line = cleaned.slice(0, m.index).split('\n').length;
    const kind = m[1].toLowerCase();
    if (kind === 'import') {
      const itemRe = /(?:url\(\s*)?['"]([^'"]+)['"]|url\(\s*([^'")\s]+)\s*\)/gi;
      let im;
      while ((im = itemRe.exec(stmt)) !== null) {
        const ref = (im[1] || im[2] || '').trim();
        if (!ref || /^(?:https?:|data:|#)/i.test(ref)) continue;
        refs.push({ specifier: ref, line });
      }
    } else {
      const single = /^\s*['"]([^'"]+)['"]/.exec(stmt);
      if (single) {
        const ref = single[1].trim();
        if (ref && !/^(?:https?:|data:|#)/i.test(ref)) {
          refs.push({ specifier: ref, line });
        }
      }
    }
  }

  // 2. Standalone url(...) asset references (skip @import url(...) already captured above)
  const urlRe = /url\(\s*(['"]?)([^'")\s]+)\1\s*\)/gi;
  while ((m = urlRe.exec(cleaned)) !== null) {
    const before = cleaned.slice(Math.max(0, m.index - 20), m.index);
    if (/@import\s+$/i.test(before)) continue;
    const ref = (m[2] || '').trim();
    if (!ref || /^(?:https?:|data:|#)/i.test(ref)) continue;
    const line = cleaned.slice(0, m.index).split('\n').length;
    refs.push({ specifier: ref, line });
  }

  return refs;
}

/**
 * Builds the static + implicit dependency graph across all projects in `workspace`.
 */
export function buildProjectGraph(workspace) {
  const nodes = Object.create(null);
  const dependencies = Object.create(null); // project -> Set<depProject>
  const dependents = Object.create(null); // project -> Set<dependentProject>
  const edges = []; // deduplicated project-level edges
  const importEdges = []; // detailed file-level import edges (consumed by boundaries.mjs)

  for (const project of workspace.projectList) {
    nodes[project.name] = {
      name: project.name,
      projectType: project.projectType,
      runtime: project.runtime,
      rootRel: project.rootRel,
      tags: [...project.tags],
      importPath: project.importPath,
      targets: Object.keys(project.targets),
    };
    dependencies[project.name] = new Set();
    dependents[project.name] = new Set();
  }

  const edgeKeys = new Set();
  function addProjectEdge(source, target, type) {
    if (!source || !target || source === target) return;
    if (!nodes[source] || !nodes[target]) return;
    dependencies[source].add(target);
    dependents[target].add(source);
    const key = `${source}->${target}:${type}`;
    if (!edgeKeys.has(key)) {
      edgeKeys.add(key);
      edges.push({ source, target, type });
    }
  }

  // 1. Static / dynamic source import analysis (+ HTML/CSS asset links into `/packages/*` & `/libs/*`)
  const ignorePaths = workspace.distDir ? new Set([path.resolve(workspace.distDir)]) : new Set();
  for (const project of workspace.projectList) {
    const files = walkFiles(project.rootDir, WALK_IGNORE_DIRS, ignorePaths);
    for (const file of files) {
      if (file.endsWith('.d.ts') || file.endsWith('.d.mts')) continue;
      const relFile = toPosix(path.relative(workspace.rootDir, file));
      if (TOOLING_ONLY_FILES.has(relFile) || TEST_OR_SPEC_FILE_RE.test(relFile)) continue;
      const ext = path.extname(file).toLowerCase();

      if (HTML_EXTENSIONS.has(ext) || STYLE_EXTENSIONS.has(ext)) {
        let assetSource;
        try {
          assetSource = fs.readFileSync(file, 'utf8');
        } catch {
          continue;
        }
        const refs = HTML_EXTENSIONS.has(ext)
          ? extractHtmlProjectRefs(assetSource)
          : extractStyleProjectRefs(assetSource);
        for (const r of refs) {
          const spec = r.specifier;
          let targetProject = null;
          let resolvedPath = null;
          let viaImportPath = false;

          const mountHit = resolveWebMountTarget(workspace, spec);
          if (mountHit) {
            targetProject = mountHit.project;
            resolvedPath = mountHit.diskPath;
            viaImportPath = mountHit.viaImportPath;
          } else if (spec.startsWith('./') || spec.startsWith('../')) {
            resolvedPath = resolveRelativeDiskTarget(file, spec);
            targetProject = findOwningProject(workspace, resolvedPath);
          } else {
            const libHit = resolveWorkspaceLibSpecifier(workspace, spec);
            if (libHit) {
              targetProject = libHit.project;
              resolvedPath = libHit.diskPath;
              viaImportPath = true;
            } else {
              const official = resolveOfficialPackageProject(workspace, spec);
              if (official) {
                targetProject = official;
                resolvedPath = official.entryAbs || official.rootDir;
                viaImportPath = true;
              }
            }
          }

          if (!targetProject || targetProject.name === project.name) continue;
          importEdges.push({
            source: project.name,
            target: targetProject.name,
            file: relFile,
            line: r.line,
            specifier: spec,
            resolvedPath,
            viaImportPath,
            typeOnly: false,
            kind: 'static',
          });
          addProjectEdge(project.name, targetProject.name, 'static');
        }
        continue;
      }

      if (!CODE_EXTENSIONS.has(ext)) continue;

      let source;
      try {
        source = fs.readFileSync(file, 'utf8');
      } catch {
        continue;
      }

      let scanSource = source;
      if (ext === '.tsx' || ext === '.jsx') {
        try {
          scanSource = transformJsx(source, { filename: file });
        } catch {
          scanSource = source;
        }
      }

      const specs = [
        ...extractImportSpecifiers(scanSource),
        ...extractRequireSpecifiers(scanSource),
      ];

      for (const s of specs) {
        const rawSpec = s.specifier;
        if (!rawSpec || rawSpec.startsWith('node:')) continue;
        const cleanSpec = rawSpec.split(/[?#]/, 1)[0].trim();
        if (!cleanSpec || cleanSpec.startsWith('node:')) continue;
        const normSpec =
          cleanSpec === '.' || cleanSpec === '..' || /^[.]{1,2}[\\/]/.test(cleanSpec)
            ? cleanSpec.replace(/\\/g, '/')
            : cleanSpec;

        let targetProject = null;
        let resolvedPath = null;
        let viaImportPath = false;

        const mountHit = resolveWebMountTarget(workspace, normSpec);
        if (mountHit) {
          targetProject = mountHit.project;
          resolvedPath = mountHit.diskPath;
          viaImportPath = mountHit.viaImportPath;
        } else if (
          normSpec === '.' ||
          normSpec === '..' ||
          normSpec.startsWith('./') ||
          normSpec.startsWith('../')
        ) {
          resolvedPath = resolveRelativeDiskTarget(file, normSpec);
          targetProject = findOwningProject(workspace, resolvedPath);
        } else {
          const libHit = resolveWorkspaceLibSpecifier(workspace, normSpec);
          if (libHit) {
            targetProject = libHit.project;
            resolvedPath = libHit.diskPath;
            viaImportPath = true;
          } else {
            const official = resolveOfficialPackageProject(workspace, normSpec);
            if (official) {
              targetProject = official;
              resolvedPath = official.entryAbs || official.rootDir;
              viaImportPath = true;
            }
          }
        }

        if (!targetProject || targetProject.name === project.name) continue;

        const edgeType = s.typeOnly ? 'type' : s.kind === 'dynamic' ? 'dynamic' : 'static';
        importEdges.push({
          source: project.name,
          target: targetProject.name,
          file: relFile,
          line: s.line,
          specifier: rawSpec,
          resolvedPath,
          viaImportPath,
          typeOnly: Boolean(s.typeOnly),
          kind: edgeType,
        });

        addProjectEdge(project.name, targetProject.name, edgeType);
      }
    }

    // 2. Implicit compile/runtime edges from project.json (`implicitDependencies`, `ssr.project`, `clientProject`)
    //    Note: `dev.options.apiProject` is a dev-server proxy link only, not a build-time dependency,
    //    keeping full-stack graphs (`api -> web -> shared`) strictly acyclic.
    for (const dep of project.implicitDependencies || []) {
      addProjectEdge(project.name, dep, 'implicit');
    }
    if (project.ssr?.project) {
      addProjectEdge(project.name, project.ssr.project, 'implicit-ssr');
    }
    const buildClient = project.targets?.build?.options?.clientProject;
    if (typeof buildClient === 'string' && buildClient) {
      addProjectEdge(project.name, buildClient, 'implicit-client');
    }
    const buildApi = project.targets?.build?.options?.apiProject;
    if (typeof buildApi === 'string' && buildApi) {
      addProjectEdge(project.name, buildApi, 'implicit-api');
    }
  }

  edges.sort((a, b) =>
    a.source.localeCompare(b.source) || a.target.localeCompare(b.target) || a.type.localeCompare(b.type)
  );

  return {
    nodes,
    dependencies,
    dependents,
    edges,
    importEdges,
  };
}

/**
 * Topologically orders projects (dependencies before dependents) using Kahn's algorithm.
 * Breaks cycles gracefully when `allowCycles` is true, or throws with the cycle path when false.
 */
export function topoSortProjects(graph, projectNames = null, { allowCycles = false } = {}) {
  const subset = new Set(projectNames ? projectNames : Object.keys(graph.nodes));
  const inDegree = new Map();
  const adj = new Map();

  for (const name of subset) {
    inDegree.set(name, 0);
    adj.set(name, []);
  }

  for (const name of subset) {
    const deps = graph.dependencies[name] || new Set();
    for (const dep of deps) {
      if (!subset.has(dep)) continue;
      // dep must come BEFORE name
      adj.get(dep).push(name);
      inDegree.set(name, (inDegree.get(name) || 0) + 1);
    }
  }

  const queue = [...subset].filter((n) => inDegree.get(n) === 0).sort();
  const sorted = [];

  while (queue.length > 0) {
    const cur = queue.shift();
    sorted.push(cur);
    const nexts = (adj.get(cur) || []).slice().sort();
    for (const next of nexts) {
      const deg = inDegree.get(next) - 1;
      inDegree.set(next, deg);
      if (deg === 0) {
        queue.push(next);
        queue.sort();
      }
    }
  }

  if (sorted.length < subset.size) {
    const remaining = [...subset].filter((n) => !sorted.includes(n)).sort();
    if (!allowCycles) {
      throw new Error(`Circular project dependency detected involving: ${remaining.join(', ')}`);
    }
    sorted.push(...remaining);
  }

  return sorted;
}

/**
 * Expands requested `{ projectName, targetName }` roots along `dependsOn` (`^target`, `target`)
 * into an executable task DAG.
 */
export function buildTaskGraph(workspace, graph, rootTasks) {
  const tasks = new Map(); // id -> { id, projectName, targetName, target, deps: Set<id> }
  const visiting = [];

  function ensureTask(projectName, targetName) {
    const proj = workspace.projects[projectName];
    const target = proj?.targets?.[targetName];
    if (!proj || !target) return null;
    const id = `${projectName}:${targetName}`;

    // Check active recursion stack BEFORE cached `tasks` lookup so mutual and self-cycles always throw.
    const cycleIdx = visiting.indexOf(id);
    if (cycleIdx !== -1) {
      const cyclePath = [...visiting.slice(cycleIdx), id].join(' -> ');
      throw new Error(`Circular task dependency detected: ${cyclePath}`);
    }
    if (tasks.has(id)) return tasks.get(id);

    visiting.push(id);
    const node = {
      id,
      projectName,
      targetName,
      project: proj,
      target,
      deps: new Set(),
    };
    tasks.set(id, node);

    for (const depSpec of target.dependsOn || []) {
      if (typeof depSpec !== 'string' || !depSpec.trim()) continue;
      if (depSpec.startsWith('^')) {
        const depTargetName = depSpec.slice(1);
        // Traverse transitively across intermediate projects that lack `depTargetName`
        // so e.g. `app -> lib-mid (no build) -> lib-base (has build)` still schedules `lib-base:build`.
        const visitedProjects = new Set();
        const queue = [...(graph.dependencies[projectName] || [])];
        while (queue.length > 0) {
          const depProjName = queue.shift();
          if (visitedProjects.has(depProjName)) continue;
          visitedProjects.add(depProjName);
          const depProj = workspace.projects[depProjName];
          if (!depProj) continue;
          if (depProj.targets?.[depTargetName]) {
            const depNode = ensureTask(depProjName, depTargetName);
            if (depNode) node.deps.add(depNode.id);
          } else {
            for (const upstream of graph.dependencies[depProjName] || []) {
              if (!visitedProjects.has(upstream)) {
                queue.push(upstream);
              }
            }
          }
        }
      } else {
        if (proj.targets?.[depSpec]) {
          const depNode = ensureTask(projectName, depSpec);
          if (depNode) node.deps.add(depNode.id);
        }
      }
    }

    visiting.pop();
    return node;
  }

  for (const rt of rootTasks) {
    ensureTask(rt.projectName, rt.targetName);
  }

  return tasks;
}

/**
 * Formats the workspace dependency graph in `text`, `json`, `mermaid`, or self-contained `html`.
 */
export function formatProjectGraph(graph, format = 'text', { colors } = {}) {
  const fmt = String(format || 'text').toLowerCase();
  const names = Object.keys(graph.nodes).sort();

  if (fmt === 'json') {
    const out = {
      nodes: names.map((n) => graph.nodes[n]),
      edges: graph.edges,
    };
    return JSON.stringify(out, null, 2) + '\n';
  }

  if (fmt === 'mermaid') {
    const lines = ['flowchart LR'];
    const idByName = new Map();
    const usedIds = new Set();
    for (const name of names) {
      let baseId = name.replace(/[^a-zA-Z0-9_]/g, '_');
      if (!/^[a-zA-Z_]/.test(baseId)) baseId = `p_${baseId}`;
      let safeId = baseId;
      let suffix = 2;
      while (usedIds.has(safeId)) {
        safeId = `${baseId}_${suffix++}`;
      }
      usedIds.add(safeId);
      idByName.set(name, safeId);
      const node = graph.nodes[name];
      const label = `${name} (${node.projectType}, ${node.runtime})`;
      lines.push(`  ${safeId}["${label.replace(/"/g, "'")}"]`);
    }
    for (const edge of graph.edges) {
      const fromId = idByName.get(edge.source) || edge.source.replace(/[^a-zA-Z0-9_]/g, '_');
      const toId = idByName.get(edge.target) || edge.target.replace(/[^a-zA-Z0-9_]/g, '_');
      const arrow = edge.type.startsWith('implicit') ? '-.->' : '-->';
      lines.push(`  ${fromId} ${arrow}|${edge.type}| ${toId}`);
    }
    return lines.join('\n') + '\n';
  }

  if (fmt === 'html') {
    const payload = serializeJsonForScript({
      nodes: names.map((n) => graph.nodes[n]),
      edges: graph.edges,
    });
    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <title>Nulweld Workspace Project Graph</title>
  <style>
    body { margin: 0; font-family: system-ui, sans-serif; background: #0f172a; color: #e2e8f0; }
    header { padding: 16px 24px; border-bottom: 1px solid #1e293b; display: flex; justify-content: space-between; align-items: center; }
    main { padding: 24px; display: grid; gap: 16px; grid-template-columns: repeat(auto-fill, minmax(280px, 1fr)); }
    .card { background: #1e293b; border: 1px solid #334155; border-radius: 10px; padding: 16px; }
    .card h2 { margin: 0 0 6px; font-size: 16px; }
    .meta { font-size: 12px; color: #94a3b8; margin-bottom: 10px; }
    .tag { display: inline-block; padding: 2px 8px; margin: 2px 4px 2px 0; border-radius: 999px; background: #334155; font-size: 11px; }
    ul { margin: 8px 0 0; padding-left: 18px; font-size: 13px; color: #cbd5e1; }
  </style>
</head>
<body>
  <header>
    <strong>Nulweld Workspace Graph</strong>
    <span>${escapeHtmlAttr(`${names.length} projects · ${graph.edges.length} edges`)}</span>
  </header>
  <main id="root"></main>
  <script type="application/json" id="graph-data">${payload}</script>
  <script type="module">
    const data = JSON.parse(document.getElementById('graph-data').textContent);
    const root = document.getElementById('root');
    const depsByNode = new Map();
    for (const e of data.edges) {
      if (!depsByNode.has(e.source)) depsByNode.set(e.source, []);
      depsByNode.get(e.source).push(e);
    }
    for (const node of data.nodes) {
      const card = document.createElement('section');
      card.className = 'card';
      const h2 = document.createElement('h2');
      h2.textContent = node.name;
      const meta = document.createElement('div');
      meta.className = 'meta';
      meta.textContent = node.projectType + ' · ' + node.runtime + ' · ' + node.rootRel;
      card.append(h2, meta);
      for (const t of node.tags) {
        const span = document.createElement('span');
        span.className = 'tag';
        span.textContent = t;
        card.append(span);
      }
      const deps = depsByNode.get(node.name) || [];
      if (deps.length > 0) {
        const ul = document.createElement('ul');
        for (const d of deps) {
          const li = document.createElement('li');
          li.textContent = d.target + ' (' + d.type + ')';
          ul.append(li);
        }
        card.append(ul);
      }
      root.append(card);
    }
  </script>
</body>
</html>
`;
  }

  // Default: human-readable text graph
  const useColor = supportsColor({ colors });
  const c = createStyler(useColor);
  const colorRuntime = (rt) => (rt === 'browser' ? c.cyan(rt) : rt === 'node' ? c.magenta(rt) : c.green(rt));
  const lines = [
    '',
    `  ${c.brand(`${GLYPHS.brand} Nulweld Workspace Graph`)} ${c.dim(`(${names.length} projects · ${graph.edges.length} edges)`)}`,
    '',
  ];
  for (const name of names) {
    const node = graph.nodes[name];
    const deps = [...(graph.dependencies[name] || [])].sort();
    const depText =
      deps.length > 0
        ? ` ${c.gray('->')} ${deps.map((d) => c.cyan(d)).join(c.dim(', '))}`
        : ` ${c.dim('(no workspace deps)')}`;
    const typeLabel = node.projectType === 'application' ? c.white('app') : c.dim('lib');
    lines.push(
      `  ${c.cyan(GLYPHS.arrow)} ${c.bold(name.padEnd(16))} ${c.dim('[')}${typeLabel}${c.dim(', ')}${colorRuntime(node.runtime)}${c.dim(']')} ${c.dim(`(${node.rootRel})`)}${depText}`,
    );
  }
  lines.push('');
  return lines.join('\n') + '\n';
}
