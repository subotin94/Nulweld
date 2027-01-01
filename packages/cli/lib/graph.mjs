/**
 * Workspace dependency graph builder, topological sorter, task DAG builder,
 * and `nulweld graph` formatters (`text`, `json`, `mermaid`, `html`).
 * Zero external dependencies.
 */

import fs from 'node:fs';
import path from 'node:path';
import {
  extractAllModuleSpecifiers,
  extractStyleReferences,
} from './lexer.mjs';
import { escapeHtmlAttr, parseHtmlTagAttrs, scanHtmlTags, serializeJsonForScript } from './html.mjs';
import { isPathInside, toPosix, validateSafeDiskPath, walkContainedFiles } from './utils.mjs';
import { findOwningProject, resolveWorkspaceLibSpecifier } from './workspace.mjs';
import { GLYPHS, createStyler, supportsColor } from './terminal.mjs';
import { transformJsx, transformJsxDetailed } from '../tsx-compiler.mjs';

const CODE_EXTENSIONS = new Set(['.js', '.mjs', '.cjs', '.ts', '.mts', '.cts', '.tsx', '.jsx']);
const HTML_EXTENSIONS = new Set(['.html', '.htm']);
const STYLE_EXTENSIONS = new Set(['.css', '.scss']);
const WALK_IGNORE_DIRS = new Set(['.git', 'node_modules', 'dist', '.nulweld', 'coverage', '.verify-dist']);
const TOOLING_ONLY_FILES = new Set(['packages/styles/sync-styles.mjs']);
const TEST_OR_SPEC_FILE_RE = /\.(?:test|spec)\.(?:mjs|js|ts|mts|cjs|tsx|jsx)$/i;

const GRAPH_INDEX_MAP = new WeakMap();

function normalizeGraphFileKey(filePath) {
  const resolved = path.resolve(filePath);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function mapRealPathIntoWorkspace(realPath, workspaceRoot, realWorkspaceRoot = null) {
  if (!workspaceRoot || !realPath) return realPath;
  try {
    const realRoot = realWorkspaceRoot || fs.realpathSync(workspaceRoot);
    if (isPathInside(realRoot, realPath)) {
      const rel = path.relative(realRoot, realPath);
      return path.resolve(workspaceRoot, rel);
    }
  } catch {}
  return realPath;
}

function resolveRealPathOrNearestAncestor(targetPath) {
  const resolved = path.resolve(targetPath);
  const trailing = [];
  let probe = resolved;
  while (true) {
    let lstat = null;
    try {
      lstat = fs.lstatSync(probe);
    } catch {
      lstat = null;
    }
    if (lstat) {
      try {
        const realBase = fs.realpathSync(probe);
        return trailing.length > 0 ? path.join(realBase, ...trailing.reverse()) : realBase;
      } catch {
        return null;
      }
    }
    const parent = path.dirname(probe);
    if (parent === probe) return resolved;
    trailing.push(path.basename(probe));
    probe = parent;
  }
}

function probeDiskPathTarget(
  base,
  { workspaceRoot = null, realWorkspaceRoot = null, isStyle = false, isTrailingSlash = false } = {},
) {
  const probeFile = (candidate) => {
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        const real = fs.realpathSync(candidate);
        return mapRealPathIntoWorkspace(real, workspaceRoot, realWorkspaceRoot);
      }
    } catch {}
    return null;
  };

  if (isStyle) {
    if (!isTrailingSlash) {
      const direct = probeFile(base);
      if (direct) return direct;

      const dir = path.dirname(base);
      const name = path.basename(base);
      const lowerName = name.toLowerCase();
      if (lowerName.endsWith('.scss') && !name.startsWith('_')) {
        const partialHit = probeFile(path.join(dir, '_' + name));
        if (partialHit) return partialHit;
      }
      for (const cand of [
        base + '.scss',
        path.join(dir, '_' + name + '.scss'),
        base + '.css',
      ]) {
        const hit = probeFile(cand);
        if (hit) return hit;
      }
    }
    try {
      if (fs.existsSync(base) && fs.statSync(base).isDirectory()) {
        for (const idxName of ['_index.scss', 'index.scss', '_index.css', 'index.css']) {
          const hit = probeFile(path.join(base, idxName));
          if (hit) return hit;
        }
      }
    } catch {}
  } else {
    const probeExts = ['.tsx', '.ts', '.js', '.mjs', '.jsx', '.mts', '.cjs'];
    if (!isTrailingSlash) {
      const direct = probeFile(base);
      if (direct) return direct;

      // TypeScript ESM extension substitution (`./foo.js` -> `./foo.tsx`/`.ts`/`.mts`/`.jsx`, `./foo.mjs` -> `./foo.mts`/`.ts`)
      const lowerBase = base.toLowerCase();
      if (lowerBase.endsWith('.js')) {
        const stem = base.slice(0, -3);
        for (const ext of ['.tsx', '.ts', '.mts', '.jsx']) {
          const hit = probeFile(stem + ext);
          if (hit) return hit;
        }
      } else if (lowerBase.endsWith('.mjs')) {
        const stem = base.slice(0, -4);
        for (const ext of ['.mts', '.ts']) {
          const hit = probeFile(stem + ext);
          if (hit) return hit;
        }
      } else if (lowerBase.endsWith('.cjs')) {
        const stem = base.slice(0, -4);
        const hit = probeFile(stem + '.cts');
        if (hit) return hit;
      }

      for (const ext of probeExts) {
        const hit = probeFile(base + ext);
        if (hit) return hit;
      }
    }
    try {
      if (fs.existsSync(base) && fs.statSync(base).isDirectory()) {
        for (const ext of probeExts) {
          const hit = probeFile(path.join(base, 'index' + ext));
          if (hit) return hit;
        }
      }
    } catch {}
  }

  const realOrAncestor = resolveRealPathOrNearestAncestor(base);
  if (realOrAncestor) {
    return mapRealPathIntoWorkspace(realOrAncestor, workspaceRoot, realWorkspaceRoot);
  }
  return base;
}

function resolveRelativeDiskTarget(
  fromFile,
  spec,
  workspaceRoot = null,
  realWorkspaceRoot = null,
  { isStyle = false } = {},
) {
  const isTrailingSlash = typeof spec === 'string' && spec.endsWith('/');
  const base = path.resolve(path.dirname(fromFile), spec);
  return probeDiskPathTarget(base, {
    workspaceRoot,
    realWorkspaceRoot,
    isStyle,
    isTrailingSlash,
  });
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

function resolveRegisteredWorkspaceLibFallback(workspace, specifier) {
  if (!workspace || typeof specifier !== 'string' || !specifier) return null;
  if (specifier.includes('\0') || specifier.includes('\\')) return null;

  const direct = workspace.libsByImportPath?.[specifier];
  if (direct && direct.isWorkspaceLib) {
    return { project: direct, diskPath: direct.entryAbs || direct.rootDir };
  }

  let best = null;
  for (const proj of workspace.projectList || []) {
    if (!proj.isWorkspaceLib || !proj.importPath) continue;
    const prefix = `${proj.importPath}/`;
    if (!specifier.startsWith(prefix)) continue;
    if (!best || proj.importPath.length > best.importPath.length) {
      best = proj;
    }
  }
  if (!best) return null;

  const sub = specifier.slice(`${best.importPath}/`.length);
  if (!sub) {
    return { project: best, diskPath: best.entryAbs || best.rootDir };
  }
  const safeSub = validateSafeDiskPath(best.rootDir, path.resolve(best.rootDir, sub));
  if (!safeSub) return null;
  return { project: best, diskPath: safeSub };
}

function resolveWebMountTarget(workspace, rawRef, realWorkspaceRoot = null, { isStyle = false } = {}) {
  if (typeof rawRef !== 'string') return null;
  const clean = rawRef.split(/[?#]/, 1)[0].trim();
  const isTrailingSlash = clean.endsWith('/');
  const resolveMapped = (mountRoot, sub) => {
    const disk = validateSafeDiskPath(mountRoot, path.resolve(mountRoot, sub));
    if (!disk) return null;
    const canonicalDisk = probeDiskPathTarget(disk, {
      workspaceRoot: workspace.rootDir,
      realWorkspaceRoot,
      isStyle,
      isTrailingSlash,
    });
    const proj = findOwningProject(workspace, canonicalDisk);
    return proj ? { project: proj, diskPath: canonicalDisk, viaImportPath: true } : null;
  };
  if (clean.startsWith('/packages/')) {
    return resolveMapped(workspace.packagesDir, clean.slice('/packages/'.length));
  }
  if (clean.startsWith('/libs/')) {
    return resolveMapped(workspace.libsDir, clean.slice('/libs/'.length));
  }
  return null;
}

function resolveConfigImportTarget(workspace, cleanSpec, realWorkspaceRoot = null, { isStyle = false } = {}) {
  const cfgImports = workspace?.config?.imports;
  if (!cfgImports || typeof cfgImports !== 'object' || typeof cleanSpec !== 'string' || !cleanSpec) {
    return null;
  }

  let mappedTarget = null;
  if (Object.hasOwn(cfgImports, cleanSpec) && typeof cfgImports[cleanSpec] === 'string') {
    mappedTarget = cfgImports[cleanSpec].trim();
  } else {
    let bestKey = '';
    let bestTarget = null;
    for (const [key, rawTarget] of Object.entries(cfgImports)) {
      if (!key.endsWith('/') || typeof rawTarget !== 'string') continue;
      if (!cleanSpec.startsWith(key)) continue;
      if (key.length > bestKey.length) {
        bestKey = key;
        bestTarget = rawTarget.trim();
      }
    }
    if (bestTarget !== null) {
      const sub = cleanSpec.slice(bestKey.length);
      if (sub.includes('\0') || sub.includes('\\')) return null;
      mappedTarget = bestTarget + sub;
    }
  }

  if (!mappedTarget || /^(?:https?:|data:|\/\/)/i.test(mappedTarget) || mappedTarget.startsWith('/__npm/')) {
    return null;
  }
  const cleanTarget = mappedTarget.split(/[?#]/, 1)[0].trim();
  if (!cleanTarget || cleanTarget.includes('\0') || cleanTarget.includes('\\')) return null;
  const normTarget = path.posix.normalize(cleanTarget.startsWith('/') ? cleanTarget : '/' + cleanTarget);

  const mountHit = resolveWebMountTarget(workspace, normTarget, realWorkspaceRoot, { isStyle });
  if (mountHit) return mountHit;

  if (normTarget.startsWith('/')) {
    const rel = normTarget.slice(1);
    const disk = validateSafeDiskPath(workspace.rootDir, path.resolve(workspace.rootDir, rel));
    if (disk) {
      const canonicalDisk = probeDiskPathTarget(disk, {
        workspaceRoot: workspace.rootDir,
        realWorkspaceRoot,
        isStyle,
        isTrailingSlash: normTarget.endsWith('/'),
      });
      const proj = findOwningProject(workspace, canonicalDisk);
      if (proj) {
        return { project: proj, diskPath: canonicalDisk, viaImportPath: true };
      }
    }
  }

  return null;
}

function extractHtmlProjectRefs(html) {
  const refs = [];
  for (const tag of scanHtmlTags(html)) {
    if (tag.isClose) continue;
    if (tag.name !== 'link' && tag.name !== 'script') continue;
    const attrs = parseHtmlTagAttrs(tag.rawAttrs);
    const ref = tag.name === 'link' ? attrs.href : attrs.src;
    if (!ref) continue;
    const line = html.slice(0, tag.start).split('\n').length;
    refs.push({ specifier: ref, line });
  }
  return refs;
}

function extractStyleProjectRefs(source) {
  const refs = [];
  const extracted = extractStyleReferences(source, {
    includeUseForward: true,
    includeImport: true,
    includeUrls: true,
  });
  for (const item of extracted) {
    const ref = (item.specifier || '').trim();
    if (!ref) continue;
    if (item.kind === 'url') {
      if (/^(?:https?:|data:|#)/i.test(ref)) continue;
    } else if (/^(?:https?:|data:|#|sass:)/i.test(ref)) {
      continue;
    }
    refs.push({ specifier: ref, line: item.line });
  }
  return refs;
}

function isIgnoredGraphFile(workspace, project, absFile, ignorePaths) {
  const resolved = path.resolve(absFile);
  if (ignorePaths && ignorePaths.size > 0) {
    for (const ig of ignorePaths) {
      if (isPathInside(ig, resolved)) {
        return true;
      }
    }
  }
  if (!isPathInside(project.rootDir, resolved)) {
    return true;
  }
  const relFromProj = toPosix(path.relative(project.rootDir, resolved));
  if (!relFromProj) {
    return true;
  }
  for (const seg of relFromProj.split('/')) {
    if (WALK_IGNORE_DIRS.has(seg)) return true;
  }
  if (resolved.endsWith('.d.ts') || resolved.endsWith('.d.mts')) return true;
  const relFile = toPosix(path.relative(workspace.rootDir, resolved));
  if (TOOLING_ONLY_FILES.has(relFile) || TEST_OR_SPEC_FILE_RE.test(relFile)) return true;
  return false;
}

function scanProjectFileImportEdges(
  workspace,
  project,
  file,
  realWorkspaceRoot,
  { sourceOverride = null, transformedJsxByFile = null } = {},
) {
  const relFile = toPosix(path.relative(workspace.rootDir, file));
  const ext = path.extname(file).toLowerCase();
  const fileImportEdges = [];

  if (HTML_EXTENSIONS.has(ext) || STYLE_EXTENSIONS.has(ext)) {
    const isStyle = STYLE_EXTENSIONS.has(ext);
    let assetSource = sourceOverride;
    if (typeof assetSource !== 'string') {
      try {
        assetSource = fs.readFileSync(file, 'utf8');
      } catch {
        return fileImportEdges;
      }
    }
    const refs = HTML_EXTENSIONS.has(ext)
      ? extractHtmlProjectRefs(assetSource)
      : extractStyleProjectRefs(assetSource);
    for (const r of refs) {
      const spec = r.specifier;
      const cleanSpec = typeof spec === 'string' ? spec.split(/[?#]/, 1)[0].trim() : '';
      if (!cleanSpec) continue;
      let targetProject = null;
      let resolvedPath = null;
      let viaImportPath = false;

      const mountHit = resolveWebMountTarget(workspace, cleanSpec, realWorkspaceRoot, { isStyle });
      if (mountHit) {
        targetProject = mountHit.project;
        resolvedPath = mountHit.diskPath;
        viaImportPath = mountHit.viaImportPath;
      } else if (cleanSpec.startsWith('./') || cleanSpec.startsWith('../')) {
        resolvedPath = resolveRelativeDiskTarget(file, cleanSpec, workspace.rootDir, realWorkspaceRoot, { isStyle });
        targetProject = findOwningProject(workspace, resolvedPath);
      } else {
        const cfgHit = resolveConfigImportTarget(workspace, cleanSpec, realWorkspaceRoot, { isStyle });
        if (cfgHit) {
          targetProject = cfgHit.project;
          resolvedPath = cfgHit.diskPath;
          viaImportPath = cfgHit.viaImportPath;
        } else {
          const libHit =
            resolveWorkspaceLibSpecifier(workspace, cleanSpec) ||
            resolveRegisteredWorkspaceLibFallback(workspace, cleanSpec);
          if (libHit) {
            targetProject = libHit.project;
            resolvedPath = libHit.diskPath;
            viaImportPath = true;
          } else {
            const official = resolveOfficialPackageProject(workspace, cleanSpec);
            if (official) {
              targetProject = official;
              resolvedPath = official.entryAbs || official.rootDir;
              viaImportPath = true;
            } else if (isStyle && !cleanSpec.startsWith('/')) {
              resolvedPath = resolveRelativeDiskTarget(
                file,
                cleanSpec,
                workspace.rootDir,
                realWorkspaceRoot,
                { isStyle: true },
              );
              targetProject = findOwningProject(workspace, resolvedPath);
            }
          }
        }
      }

      if (!targetProject || targetProject.name === project.name) continue;
      fileImportEdges.push({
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
    }
    return fileImportEdges;
  }

  if (!CODE_EXTENSIONS.has(ext)) return fileImportEdges;

  let source = sourceOverride;
  if (typeof source !== 'string') {
    try {
      source = fs.readFileSync(file, 'utf8');
    } catch {
      return fileImportEdges;
    }
  }

  let scanSource = source;
  if (ext === '.tsx' || ext === '.jsx') {
    try {
      if (transformedJsxByFile) {
        const detailed = transformJsxDetailed(source, { filename: file });
        transformedJsxByFile.set(normalizeGraphFileKey(file), { source, detailed });
        scanSource = detailed.code;
      } else {
        scanSource = transformJsx(source, { filename: file });
      }
    } catch {
      scanSource = source;
    }
  }

  const specs = extractAllModuleSpecifiers(scanSource);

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

    const mountHit = resolveWebMountTarget(workspace, normSpec, realWorkspaceRoot);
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
      resolvedPath = resolveRelativeDiskTarget(file, normSpec, workspace.rootDir, realWorkspaceRoot);
      targetProject = findOwningProject(workspace, resolvedPath);
    } else {
      const cfgHit = resolveConfigImportTarget(workspace, normSpec, realWorkspaceRoot);
      if (cfgHit) {
        targetProject = cfgHit.project;
        resolvedPath = cfgHit.diskPath;
        viaImportPath = cfgHit.viaImportPath;
      } else {
        const libHit =
          resolveWorkspaceLibSpecifier(workspace, normSpec) ||
          resolveRegisteredWorkspaceLibFallback(workspace, normSpec);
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
    }

    if (!targetProject || targetProject.name === project.name) continue;

    const edgeType = s.typeOnly ? 'type' : s.kind === 'dynamic' ? 'dynamic' : 'static';
    fileImportEdges.push({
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
  }

  return fileImportEdges;
}

function materializeGraphFromIndex(nodes, fileEdgesByPath, implicitProjectEdges) {
  const dependencies = Object.create(null);
  const dependents = Object.create(null);
  const edges = [];
  const importEdges = [];

  for (const name of Object.keys(nodes)) {
    dependencies[name] = new Set();
    dependents[name] = new Set();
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

  for (const entry of fileEdgesByPath.values()) {
    for (const ie of entry.importEdges) {
      importEdges.push(ie);
      addProjectEdge(ie.source, ie.target, ie.kind);
    }
  }
  for (const imp of implicitProjectEdges) {
    addProjectEdge(imp.source, imp.target, imp.type);
  }

  edges.sort((a, b) =>
    a.source.localeCompare(b.source) || a.target.localeCompare(b.target) || a.type.localeCompare(b.type)
  );

  return { dependencies, dependents, edges, importEdges };
}

/**
 * Builds the static + implicit dependency graph across all projects in `workspace`.
 */
export function buildProjectGraph(workspace) {
  const nodes = Object.create(null);
  const fileEdgesByPath = new Map();
  const implicitProjectEdges = [];
  let realWorkspaceRoot = null;
  try {
    realWorkspaceRoot = fs.realpathSync(workspace.rootDir);
  } catch {
    realWorkspaceRoot = path.resolve(workspace.rootDir);
  }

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
  }

  // 1. Static / dynamic source import analysis (+ HTML/CSS asset links into `/packages/*` & `/libs/*`)
  const ignorePaths = workspace.distDir ? new Set([path.resolve(workspace.distDir)]) : new Set();
  for (const project of workspace.projectList) {
    const files = walkContainedFiles(project.rootDir, {
      ignoreDirs: WALK_IGNORE_DIRS,
      ignorePaths,
      containmentRoot: realWorkspaceRoot,
    });
    for (const file of files) {
      if (file.endsWith('.d.ts') || file.endsWith('.d.mts')) continue;
      const relFile = toPosix(path.relative(workspace.rootDir, file));
      if (TOOLING_ONLY_FILES.has(relFile) || TEST_OR_SPEC_FILE_RE.test(relFile)) continue;
      const ext = path.extname(file).toLowerCase();
      if (!HTML_EXTENSIONS.has(ext) && !STYLE_EXTENSIONS.has(ext) && !CODE_EXTENSIONS.has(ext)) {
        continue;
      }

      const fileImportEdges = scanProjectFileImportEdges(workspace, project, file, realWorkspaceRoot);
      if (fileImportEdges.length > 0) {
        fileEdgesByPath.set(normalizeGraphFileKey(file), {
          projectName: project.name,
          importEdges: fileImportEdges,
        });
      }
    }

    // 2. Implicit compile/runtime edges from project.json (`implicitDependencies`, `ssr.project`, `clientProject`)
    //    Note: `dev.options.apiProject` is a dev-server proxy link only, not a build-time dependency,
    //    keeping full-stack graphs (`api -> web -> shared`) strictly acyclic.
    for (const dep of project.implicitDependencies || []) {
      implicitProjectEdges.push({ source: project.name, target: dep, type: 'implicit' });
    }
    if (project.ssr?.project) {
      implicitProjectEdges.push({ source: project.name, target: project.ssr.project, type: 'implicit-ssr' });
    }
    const buildClient = project.targets?.build?.options?.clientProject;
    if (typeof buildClient === 'string' && buildClient) {
      implicitProjectEdges.push({ source: project.name, target: buildClient, type: 'implicit-client' });
    }
    const buildApi = project.targets?.build?.options?.apiProject;
    if (typeof buildApi === 'string' && buildApi) {
      implicitProjectEdges.push({ source: project.name, target: buildApi, type: 'implicit-api' });
    }
  }

  const materialized = materializeGraphFromIndex(nodes, fileEdgesByPath, implicitProjectEdges);
  const graph = {
    nodes,
    dependencies: materialized.dependencies,
    dependents: materialized.dependents,
    edges: materialized.edges,
    importEdges: materialized.importEdges,
  };

  GRAPH_INDEX_MAP.set(graph, {
    realWorkspaceRoot,
    ignorePaths,
    fileEdgesByPath,
    implicitProjectEdges,
  });

  return graph;
}

/**
 * Incrementally updates an existing `ProjectGraph` for a small set of changed/deleted files
 * without rescanning untouched workspace projects. Falls back to a full rebuild if the graph
 * lacks an index (e.g. first build or manifest change).
 */
export function updateProjectGraphForFiles(
  workspace,
  graph,
  absFiles,
  { sourceByFile = null, transformedJsxByFile = null } = {},
) {
  const index = graph ? GRAPH_INDEX_MAP.get(graph) : null;
  if (!workspace?.isWorkspace || !graph || !index) {
    const rebuilt = buildProjectGraph(workspace);
    return { graph: rebuilt, updatedFiles: absFiles?.length || 0, edgesChanged: true };
  }
  if (!Array.isArray(absFiles) || absFiles.length === 0) {
    return { graph, updatedFiles: 0, edgesChanged: false };
  }

  const prevEdgeSig = graph.edges.map((e) => `${e.source}->${e.target}:${e.type}`).join('|');
  let touchedAny = false;

  for (const rawFile of absFiles) {
    if (!rawFile) continue;
    const absFile = path.resolve(rawFile);
    const key = normalizeGraphFileKey(absFile);
    const ext = path.extname(absFile).toLowerCase();
    const owner = findOwningProject(workspace, absFile);

    const isScannableExt = HTML_EXTENSIONS.has(ext) || STYLE_EXTENSIONS.has(ext) || CODE_EXTENSIONS.has(ext);
    let existsAsFile = false;
    if (owner && isScannableExt && !isIgnoredGraphFile(workspace, owner, absFile, index.ignorePaths)) {
      try {
        existsAsFile = fs.existsSync(absFile) && fs.statSync(absFile).isFile();
      } catch {
        existsAsFile = false;
      }
    }

    if (!existsAsFile) {
      if (index.fileEdgesByPath.delete(key)) {
        touchedAny = true;
      }
      let existsAsDir = false;
      try {
        existsAsDir = fs.existsSync(absFile) && fs.statSync(absFile).isDirectory();
      } catch {
        existsAsDir = false;
      }
      if (!existsAsDir && path.dirname(absFile) !== absFile) {
        const dirPrefix = key.endsWith(path.sep) ? key : `${key}${path.sep}`;
        for (const cachedKey of [...index.fileEdgesByPath.keys()]) {
          if (cachedKey.startsWith(dirPrefix)) {
            index.fileEdgesByPath.delete(cachedKey);
            touchedAny = true;
          }
        }
      }
      continue;
    }

    const sourceOverride = sourceByFile?.get(key) ?? null;
    const nextEdges = scanProjectFileImportEdges(workspace, owner, absFile, index.realWorkspaceRoot, {
      sourceOverride,
      transformedJsxByFile,
    });
    if (nextEdges.length > 0) {
      index.fileEdgesByPath.set(key, {
        projectName: owner.name,
        importEdges: nextEdges,
      });
      touchedAny = true;
    } else if (index.fileEdgesByPath.delete(key)) {
      touchedAny = true;
    }
  }

  if (!touchedAny) {
    return { graph, updatedFiles: 0, edgesChanged: false };
  }

  const materialized = materializeGraphFromIndex(
    graph.nodes,
    index.fileEdgesByPath,
    index.implicitProjectEdges,
  );
  graph.dependencies = materialized.dependencies;
  graph.dependents = materialized.dependents;
  graph.edges = materialized.edges;
  graph.importEdges = materialized.importEdges;

  const nextEdgeSig = graph.edges.map((e) => `${e.source}->${e.target}:${e.type}`).join('|');
  return {
    graph,
    updatedFiles: absFiles.length,
    edgesChanged: nextEdgeSig !== prevEdgeSig,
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
      const remainingSet = new Set(remaining);
      const state = new Map(); // 1 = visiting, 2 = visited
      const stack = [];
      let cyclePath = null;

      function findCycle(node) {
        state.set(node, 1);
        stack.push(node);
        const deps = [...(graph.dependencies[node] || [])]
          .filter((d) => remainingSet.has(d))
          .sort();
        for (const dep of deps) {
          const st = state.get(dep) || 0;
          if (st === 1) {
            const startIdx = stack.indexOf(dep);
            cyclePath = [...stack.slice(startIdx), dep];
            return true;
          }
          if (st === 0 && findCycle(dep)) return true;
        }
        stack.pop();
        state.set(node, 2);
        return false;
      }

      for (const name of remaining) {
        if (!state.get(name) && findCycle(name)) break;
      }
      if (cyclePath) {
        throw new Error(`Circular project dependency detected: ${cyclePath.join(' -> ')}`);
      }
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
    const MERMAID_RESERVED_IDS = new Set([
      'end', 'subgraph', 'click', 'style', 'class', 'classdef', 'default', 'direction', 'graph', 'flowchart',
    ]);
    const toMermaidBaseId = (raw) => {
      let baseId = String(raw ?? '').replace(/[^a-zA-Z0-9_]/g, '_');
      if (!baseId || !/^[a-zA-Z_]/.test(baseId) || MERMAID_RESERVED_IDS.has(baseId.toLowerCase())) {
        baseId = `p_${baseId}`;
      }
      return baseId;
    };
    const lines = ['flowchart LR'];
    const idByName = new Map();
    const usedIds = new Set();
    for (const name of names) {
      const baseId = toMermaidBaseId(name);
      let safeId = baseId;
      let suffix = 2;
      while (usedIds.has(safeId)) {
        safeId = `${baseId}_${suffix++}`;
      }
      usedIds.add(safeId);
      idByName.set(name, safeId);
      const node = graph.nodes[name];
      const label = `${name} (${node.projectType}, ${node.runtime})`
        .replace(/[\r\n]/g, '')
        .replace(/"/g, "'");
      lines.push(`  ${safeId}["${label}"]`);
    }
    for (const edge of graph.edges) {
      const fromId = idByName.get(edge.source) || toMermaidBaseId(edge.source);
      const toId = idByName.get(edge.target) || toMermaidBaseId(edge.target);
      const rawType = String(edge.type ?? '');
      const arrow = rawType.startsWith('implicit') ? '-.->' : '-->';
      const safeEdgeType = rawType.replace(/[|\r\n]/g, '_');
      lines.push(`  ${fromId} ${arrow}|${safeEdgeType}| ${toId}`);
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
