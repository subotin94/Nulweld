/**
 * Native zero-dependency Nulweld Workspace & Project Registry (`nulweld.json` + `project.json`).
 * Discovers `apps/*`, `libs/*`, and `packages/*`, synthesizes default targets, maps workspace
 * library `importPath` aliases for browser/Node/build, and resolves project names or paths.
 */

import fs from 'node:fs';
import path from 'node:path';
import { CLI_PACKAGES_DIR } from './constants.mjs';
import {
  findWorkspaceRoot,
  isPathInside,
  toPosix,
  validateSafeDiskPath,
} from './utils.mjs';

export const DEFAULT_WORKSPACE_LAYOUT = Object.freeze({
  appsDir: 'apps',
  libsDir: 'libs',
  packagesDir: 'packages',
  distDir: 'dist',
});

export const VALID_PROJECT_TYPES = Object.freeze(['application', 'library']);
export const VALID_PROJECT_RUNTIMES = Object.freeze(['browser', 'node', 'isomorphic']);

export const DEFAULT_CACHEABLE_TARGETS = Object.freeze(['build', 'test', 'lint', 'audit']);

export const DEFAULT_BOUNDARY_RULES = Object.freeze([
  { sourceTag: 'type:lib', notDependOnLibsWithTags: ['type:app', 'type:e2e'] },
  { sourceTag: 'runtime:browser', notDependOnLibsWithTags: ['runtime:node'] },
  { sourceTag: 'runtime:isomorphic', onlyDependOnLibsWithTags: ['runtime:isomorphic'] },
]);

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const SAFE_PROJECT_NAME_RE = /^[a-z0-9][a-z0-9._-]*$/i;
const FORBIDDEN_BROWSER_LIB_FILES = new Set([
  'project.json',
  'package.json',
  'nulweld.json',
  'nulweld.lock.json',
  'nulweld.lint.mjs',
  'tsconfig.json',
]);
const TEST_OR_SPEC_FILE_RE = /\.(?:test|spec)\.(?:mjs|js|ts|mts|cjs|tsx|jsx)$/i;
const DISCOVERY_IGNORE_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  '.nulweld',
  'coverage',
  '.verify-dist',
  '.verify-vendor',
]);

function isPlainObject(val) {
  return Boolean(val && typeof val === 'object' && !Array.isArray(val));
}

function cloneSafeValue(val) {
  if (Array.isArray(val)) {
    return val.map((item) => cloneSafeValue(item));
  }
  if (isPlainObject(val)) {
    return cloneSafeObject(val);
  }
  return val;
}

function cloneSafeObject(obj) {
  if (!isPlainObject(obj)) return {};
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    if (FORBIDDEN_KEYS.has(k)) continue;
    out[k] = cloneSafeValue(v);
  }
  return out;
}

function normalizeLayoutDir(raw, fallback, rootDir) {
  const value = typeof raw === 'string' && raw.trim() ? raw.trim() : fallback;
  const cleaned = value
    .replace(/\\/g, '/')
    .replace(/^(?:\.\/)+/, '')
    .replace(/^\/+|\/+$/g, '');
  if (!cleaned) return fallback;
  const resolved = path.resolve(rootDir, cleaned);
  if (!isPathInside(rootDir, resolved)) {
    throw new Error(`Unsafe workspace layout directory "${raw}" escapes workspace root.`);
  }
  return cleaned;
}

export function sameDiskPath(a, b) {
  const normA = path.resolve(a);
  const normB = path.resolve(b);
  if (process.platform === 'win32') {
    return normA.toLowerCase() === normB.toLowerCase();
  }
  return normA === normB;
}

function isFileExcludedByTestOpts(workspaceRoot, absFile, testOpts) {
  if (!Array.isArray(testOpts?.exclude) || testOpts.exclude.length === 0) return false;
  for (const relExcl of testOpts.exclude) {
    if (typeof relExcl !== 'string' || !relExcl.trim()) continue;
    const absExcl = path.resolve(workspaceRoot, relExcl.trim());
    if (sameDiskPath(absExcl, absFile) || isPathInside(absExcl, absFile)) {
      return true;
    }
  }
  return false;
}

function sanitizeScope(raw) {
  const cleaned = String(raw || 'workspace')
    .trim()
    .toLowerCase()
    .replace(/^@/, '')
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return cleaned || 'workspace';
}

function resolveDefaultEntry(projectDir, runtime) {
  const candidates =
    runtime === 'node'
      ? ['index.tsx', 'index.ts', 'index.js', 'index.mjs', 'main.ts', 'src/index.tsx', 'src/index.ts', 'src/main.ts']
      : ['index.tsx', 'index.ts', 'index.js', 'index.mjs', 'src/index.tsx', 'src/index.ts'];
  for (const rel of candidates) {
    const abs = path.join(projectDir, ...rel.split('/'));
    if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
      return abs;
    }
  }
  return null;
}

function resolveDefaultServerEntry(projectDir) {
  const candidates = ['main.ts', 'src/main.ts', 'index.ts', 'src/index.ts', 'main.js', 'index.js'];
  for (const rel of candidates) {
    const abs = path.join(projectDir, ...rel.split('/'));
    if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
      return abs;
    }
  }
  return path.join(projectDir, 'main.ts');
}

function synthesizeDefaultTargets(project, layout, targetDefaults, cacheableTargets = DEFAULT_CACHEABLE_TARGETS) {
  const cacheableSet = new Set(Array.isArray(cacheableTargets) ? cacheableTargets : DEFAULT_CACHEABLE_TARGETS);
  const defaults = {};
  const distOut = toPosix(path.posix.join(layout.distDir, project.rootRel));

  if (project.projectType === 'application') {
    if (project.runtime === 'node') {
      const entryRel = toPosix(
        path.relative(project.workspaceRoot, resolveDefaultServerEntry(project.rootDir))
      );
      defaults.dev = {
        executor: 'nulweld:server',
        cache: false,
        options: { entry: entryRel, port: 3000, watch: true },
      };
      defaults.build = {
        executor: 'nulweld:build-server',
        options: { entry: entryRel, out: distOut },
        outputs: [distOut],
      };
    } else {
      defaults.dev = {
        executor: 'nulweld:dev',
        cache: false,
        options: { dir: project.rootRel, port: 4200 },
      };
      defaults.build = {
        executor: 'nulweld:build',
        options: { dir: project.rootRel, out: distOut },
        outputs: [distOut],
      };
    }
  }

  defaults.test = {
    executor: 'nulweld:test',
    options: {},
  };
  defaults.lint = {
    executor: 'nulweld:lint',
    options: {},
  };
  defaults.audit = {
    executor: 'nulweld:audit',
    options: {},
  };

  const merged = Object.create(null);
  const allTargetNames = new Set([
    ...Object.keys(defaults),
    ...Object.keys(project.rawTargets || {}),
  ]);

  for (const targetName of allTargetNames) {
    if (FORBIDDEN_KEYS.has(targetName)) continue;
    const base = Object.hasOwn(defaults, targetName) ? defaults[targetName] : {};
    const wsDefault =
      targetDefaults && Object.hasOwn(targetDefaults, targetName) && isPlainObject(targetDefaults[targetName])
        ? targetDefaults[targetName]
        : {};
    const explicit =
      project.rawTargets && Object.hasOwn(project.rawTargets, targetName) && isPlainObject(project.rawTargets[targetName])
        ? project.rawTargets[targetName]
        : {};

    // Skip targets that have no executor (e.g. build on a pure library unless explicitly declared)
    const executor = explicit.executor || base.executor || wsDefault.executor || null;
    if (!executor) continue;

    const options = {
      ...(isPlainObject(wsDefault.options) ? cloneSafeObject(wsDefault.options) : {}),
      ...(isPlainObject(base.options) ? cloneSafeObject(base.options) : {}),
      ...(isPlainObject(explicit.options) ? cloneSafeObject(explicit.options) : {}),
    };

    const dependsOn = Array.isArray(explicit.dependsOn)
      ? [...explicit.dependsOn]
      : Array.isArray(wsDefault.dependsOn)
        ? [...wsDefault.dependsOn]
        : Array.isArray(base.dependsOn)
          ? [...base.dependsOn]
          : [];

    const outputs = Array.isArray(explicit.outputs)
      ? [...explicit.outputs]
      : Array.isArray(base.outputs)
        ? [...base.outputs]
        : Array.isArray(wsDefault.outputs)
          ? [...wsDefault.outputs]
          : [];

    const isServeExecutor = executor === 'nulweld:dev' || executor === 'nulweld:server';
    const cache = isServeExecutor
      ? false
      : explicit.cache !== undefined
        ? Boolean(explicit.cache)
        : wsDefault.cache !== undefined
          ? Boolean(wsDefault.cache)
          : base.cache !== undefined
            ? Boolean(base.cache)
            : cacheableSet.has(targetName);

    merged[targetName] = {
      executor,
      options,
      dependsOn,
      outputs,
      cache,
    };
  }

  return merged;
}

function findWorkspaceLibBarrels(projRootDir, maxDepth = 4) {
  const barrels = [];
  const indexCandidates = ['index.tsx', 'index.ts', 'index.js', 'index.mjs'];
  function scan(dir, depth) {
    if (depth > maxDepth) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (
        DISCOVERY_IGNORE_DIRS.has(entry.name) ||
        entry.name.startsWith('.') ||
        entry.name.startsWith('.verify-')
      ) {
        continue;
      }
      if (!entry.isDirectory()) continue;
      const childDir = path.join(dir, entry.name);
      const safeChild = validateSafeDiskPath(projRootDir, childDir);
      if (!safeChild) continue;
      const hasSiblingFile = ['.tsx', '.ts', '.js', '.mjs'].some((ext) => {
        const sib = validateSafeDiskPath(projRootDir, path.join(dir, entry.name + ext));
        if (!sib) return false;
        try {
          return fs.existsSync(sib) && fs.statSync(sib).isFile();
        } catch {
          return false;
        }
      });
      if (!hasSiblingFile) {
        for (const idxName of indexCandidates) {
          const idxAbs = validateSafeDiskPath(safeChild, path.join(safeChild, idxName));
          if (idxAbs && fs.existsSync(idxAbs) && fs.statSync(idxAbs).isFile()) {
            const subDir = toPosix(path.relative(projRootDir, safeChild));
            const indexRel = toPosix(path.relative(projRootDir, idxAbs));
            barrels.push({ subDir, indexRel });
            break;
          }
        }
      }
      scan(safeChild, depth + 1);
    }
  }
  scan(projRootDir, 1);
  return barrels;
}

function findProjectJsonFiles(baseDir, rootDir, maxDepth = 3) {
  const found = [];
  if (!baseDir || !fs.existsSync(baseDir) || !fs.statSync(baseDir).isDirectory()) {
    return found;
  }

  function scan(dir, depth) {
    if (depth > maxDepth) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (DISCOVERY_IGNORE_DIRS.has(entry.name) || entry.name.startsWith('.verify-')) continue;
      if (!entry.isDirectory()) continue;
      const childDir = path.join(dir, entry.name);
      const safeDir = validateSafeDiskPath(rootDir, childDir);
      if (!safeDir) continue;
      const projJson = path.join(safeDir, 'project.json');
      if (fs.existsSync(projJson) && fs.statSync(projJson).isFile()) {
        found.push(projJson);
        // Do not recurse inside a discovered project root
        continue;
      }
      scan(safeDir, depth + 1);
    }
  }

  scan(baseDir, 1);
  return found.sort();
}

export function hasWorkspaceConfig(rootDir) {
  const cfgPath = path.join(path.resolve(rootDir), 'nulweld.json');
  if (!fs.existsSync(cfgPath)) return false;
  try {
    const parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    return isPlainObject(parsed?.workspace);
  } catch {
    return false;
  }
}

/**
 * Loads the Nulweld workspace manifest (`nulweld.json`) and all discovered `project.json` projects.
 * Works gracefully in both workspace repos (`workspace` field present or `project.json` present)
 * and legacy single-app directories (`isWorkspace: false`).
 */
export function loadWorkspace(startDir = process.cwd(), { rootDir: explicitRoot = null } = {}) {
  const rootDir = explicitRoot ? path.resolve(explicitRoot) : findWorkspaceRoot(startDir);
  const configPath = path.join(rootDir, 'nulweld.json');
  let config = { imports: {} };
  if (fs.existsSync(configPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(configPath, 'utf8'));
      if (isPlainObject(parsed)) {
        config = cloneSafeObject(parsed);
      }
    } catch (err) {
      throw new Error(`Invalid JSON in workspace config ${configPath}: ${err.message}`);
    }
  }

  const wsRaw = isPlainObject(config.workspace) ? config.workspace : null;
  const layout = {
    appsDir: normalizeLayoutDir(wsRaw?.layout?.appsDir, DEFAULT_WORKSPACE_LAYOUT.appsDir, rootDir),
    libsDir: normalizeLayoutDir(wsRaw?.layout?.libsDir, DEFAULT_WORKSPACE_LAYOUT.libsDir, rootDir),
    packagesDir: normalizeLayoutDir(wsRaw?.layout?.packagesDir, DEFAULT_WORKSPACE_LAYOUT.packagesDir, rootDir),
    distDir: normalizeLayoutDir(wsRaw?.layout?.distDir, DEFAULT_WORKSPACE_LAYOUT.distDir, rootDir),
  };

  const scope = sanitizeScope(wsRaw?.scope || config.name || 'workspace');
  const targetDefaults = isPlainObject(wsRaw?.targetDefaults) ? wsRaw.targetDefaults : {};
  const cacheConfig = {
    enabled: wsRaw?.cache?.enabled !== false,
    dir: typeof wsRaw?.cache?.dir === 'string' ? wsRaw.cache.dir : '.nulweld/cache',
    cacheableTargets: Array.isArray(wsRaw?.cache?.cacheableTargets)
      ? [...wsRaw.cache.cacheableTargets]
      : [...DEFAULT_CACHEABLE_TARGETS],
  };
  const affectedConfig = {
    defaultBase: typeof wsRaw?.affected?.defaultBase === 'string' ? wsRaw.affected.defaultBase : 'main',
  };
  const boundariesConfig = {
    enforce: wsRaw?.boundaries?.enforce !== false,
    rules: Array.isArray(wsRaw?.boundaries?.rules)
      ? wsRaw.boundaries.rules.map((r) => cloneSafeObject(r))
      : DEFAULT_BOUNDARY_RULES.map((r) => cloneSafeObject(r)),
  };

  const projects = Object.create(null);
  const projectList = [];
  const libsByImportPath = Object.create(null);
  const libsDirAbs = path.resolve(rootDir, layout.libsDir);
  const packagesDirAbs = fs.existsSync(path.resolve(rootDir, layout.packagesDir))
    ? path.resolve(rootDir, layout.packagesDir)
    : CLI_PACKAGES_DIR;
  const appsDirAbs = path.resolve(rootDir, layout.appsDir);

  const searchDirs = [
    { dir: appsDirAbs, kind: 'apps' },
    { dir: libsDirAbs, kind: 'libs' },
    { dir: path.resolve(rootDir, layout.packagesDir), kind: 'packages' },
  ];

  const discoveredFiles = [];
  const seenProjFiles = new Set();
  for (const { dir, kind } of searchDirs) {
    for (const projFile of findProjectJsonFiles(dir, rootDir)) {
      const norm = path.resolve(projFile);
      if (seenProjFiles.has(norm)) continue;
      seenProjFiles.add(norm);
      discoveredFiles.push({ projFile: norm, kind });
    }
  }

  for (const { projFile, kind } of discoveredFiles) {
    let raw;
    try {
      raw = JSON.parse(fs.readFileSync(projFile, 'utf8'));
    } catch (err) {
      throw new Error(`Invalid JSON in ${toPosix(path.relative(rootDir, projFile))}: ${err.message}`);
    }
    if (!isPlainObject(raw)) {
      throw new Error(`Project manifest must be a JSON object: ${projFile}`);
    }
    const projRootDir = path.dirname(projFile);
    const rootRel = toPosix(path.relative(rootDir, projRootDir));
    const name = typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : path.basename(projRootDir);

    if (!SAFE_PROJECT_NAME_RE.test(name) || FORBIDDEN_KEYS.has(name)) {
      throw new Error(`Invalid project name "${name}" in ${rootRel}/project.json`);
    }
    if (projects[name]) {
      throw new Error(
        `Duplicate project name "${name}" found at ${rootRel}/project.json (already defined at ${projects[name].rootRel}/project.json)`
      );
    }

    const projectType =
      typeof raw.projectType === 'string' && VALID_PROJECT_TYPES.includes(raw.projectType)
        ? raw.projectType
        : kind === 'apps'
          ? 'application'
          : 'library';

    const runtime =
      typeof raw.runtime === 'string' && VALID_PROJECT_RUNTIMES.includes(raw.runtime)
        ? raw.runtime
        : kind === 'libs'
          ? 'isomorphic'
          : 'browser';

    const sourceRootRel =
      typeof raw.sourceRoot === 'string' && raw.sourceRoot.trim()
        ? toPosix(raw.sourceRoot.trim()).replace(/^\/+|\/+$/g, '')
        : rootRel;
    const sourceRootDir = validateSafeDiskPath(projRootDir, path.resolve(rootDir, sourceRootRel));
    if (!sourceRootDir) {
      throw new Error(`Unsafe sourceRoot "${raw.sourceRoot}" in ${rootRel}/project.json (must stay inside ${rootRel})`);
    }

    const tags = Array.isArray(raw.tags)
      ? raw.tags.filter((t) => typeof t === 'string' && t.trim()).map((t) => t.trim())
      : [
          projectType === 'application' ? 'type:app' : 'type:lib',
          `runtime:${runtime}`,
          kind === 'packages' ? 'scope:framework' : 'scope:shared',
        ];

    const isOfficialPackage = kind === 'packages' && isPathInside(path.resolve(rootDir, layout.packagesDir), projRootDir);
    const isWorkspaceLib = kind === 'libs' && isPathInside(libsDirAbs, projRootDir);

    // Resolve entry & importPath for libraries
    let importPath = typeof raw.importPath === 'string' && raw.importPath.trim() ? raw.importPath.trim() : null;
    let entryAbs = null;
    let entryRel = null;

    if (typeof raw.entry === 'string' && raw.entry.trim()) {
      const candidate = validateSafeDiskPath(projRootDir, path.resolve(rootDir, raw.entry.trim()));
      if (!candidate) {
        throw new Error(`Unsafe entry "${raw.entry}" in ${rootRel}/project.json (must stay inside ${rootRel})`);
      }
      entryAbs = candidate;
      entryRel = toPosix(path.relative(rootDir, entryAbs));
    } else if (projectType === 'library') {
      const pkgJsonPath = path.join(projRootDir, 'package.json');
      if (isOfficialPackage && fs.existsSync(pkgJsonPath)) {
        try {
          const pkg = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8'));
          if (!importPath && typeof pkg?.name === 'string') {
            importPath = pkg.name;
          }
          const mainExport =
            typeof pkg?.exports?.['.'] === 'string'
              ? pkg.exports['.']
              : typeof pkg?.exports?.['.']?.default === 'string'
                ? pkg.exports['.'].default
                : typeof pkg?.main === 'string'
                  ? pkg.main
                  : null;
          if (mainExport) {
            const candidate = validateSafeDiskPath(projRootDir, path.resolve(projRootDir, mainExport));
            if (candidate) {
              entryAbs = candidate;
              entryRel = toPosix(path.relative(rootDir, entryAbs));
            }
          }
        } catch {}
      }
      if (!entryAbs) {
        const autoEntry = resolveDefaultEntry(sourceRootDir, runtime);
        if (autoEntry) {
          entryAbs = autoEntry;
          entryRel = toPosix(path.relative(rootDir, autoEntry));
        }
      }
    }

    if (projectType === 'library' && !importPath && isWorkspaceLib) {
      importPath = `@${scope}/${name}`;
    }

    // Parse optional SSR declaration (`ssr: { project, entry }`)
    let ssr = null;
    if (isPlainObject(raw.ssr)) {
      const ssrProject = typeof raw.ssr.project === 'string' ? raw.ssr.project.trim() : '';
      const ssrEntryRaw = typeof raw.ssr.entry === 'string' ? raw.ssr.entry.trim() : '';
      if (ssrProject) {
        let ssrEntryAbs = null;
        let ssrEntryRel = null;
        if (ssrEntryRaw) {
          ssrEntryAbs = validateSafeDiskPath(rootDir, path.resolve(rootDir, ssrEntryRaw));
          if (!ssrEntryAbs) {
            throw new Error(`Unsafe ssr.entry "${ssrEntryRaw}" in ${rootRel}/project.json`);
          }
          ssrEntryRel = toPosix(path.relative(rootDir, ssrEntryAbs));
        }
        ssr = { project: ssrProject, entry: ssrEntryRel, entryAbs: ssrEntryAbs };
      }
    }

    const implicitDependencies = Array.isArray(raw.implicitDependencies)
      ? raw.implicitDependencies.filter((d) => typeof d === 'string' && d.trim()).map((d) => d.trim())
      : [];

    const project = {
      name,
      kind,
      projectType,
      runtime,
      rootDir: projRootDir,
      rootRel,
      sourceRootDir,
      sourceRootRel,
      manifestPath: projFile,
      tags,
      importPath,
      entry: entryRel,
      entryAbs,
      ssr,
      implicitDependencies,
      isOfficialPackage,
      isWorkspaceLib,
      workspaceRoot: rootDir,
      rawTargets: isPlainObject(raw.targets) ? cloneSafeObject(raw.targets) : {},
      targets: {},
    };

    project.targets = synthesizeDefaultTargets(project, layout, targetDefaults, cacheConfig.cacheableTargets);
    projects[name] = project;
    projectList.push(project);

    if (importPath && !FORBIDDEN_KEYS.has(importPath)) {
      if (libsByImportPath[importPath]) {
        throw new Error(
          `Duplicate importPath "${importPath}" in ${rootRel}/project.json (already claimed by "${libsByImportPath[importPath].name}")`
        );
      }
      libsByImportPath[importPath] = project;
    }
  }

  projectList.sort((a, b) => a.name.localeCompare(b.name));

  // Build workspace lib browser & full import maps (including subdirectory barrel `index.{tsx,ts,js,mjs}`)
  const browserLibImports = {};
  const allLibImports = {};
  for (const proj of projectList) {
    if (!proj.isWorkspaceLib || !proj.importPath) continue;
    if (!isPathInside(libsDirAbs, proj.rootDir)) continue;
    const relInsideLibs = toPosix(path.relative(libsDirAbs, proj.rootDir));
    const isBrowserAccessible = proj.runtime === 'browser' || proj.runtime === 'isomorphic';

    if (proj.entryAbs && isPathInside(libsDirAbs, proj.entryAbs)) {
      const entryInsideLibs = toPosix(path.relative(libsDirAbs, proj.entryAbs));
      const webTarget = `/libs/${entryInsideLibs}`;
      allLibImports[proj.importPath] = webTarget;
      if (isBrowserAccessible) {
        browserLibImports[proj.importPath] = webTarget;
      }
    }

    allLibImports[`${proj.importPath}/`] = `/libs/${relInsideLibs}/`;
    if (isBrowserAccessible) {
      browserLibImports[`${proj.importPath}/`] = `/libs/${relInsideLibs}/`;
    }
    for (const barrel of findWorkspaceLibBarrels(proj.rootDir)) {
      const barrelSpec = `${proj.importPath}/${barrel.subDir}`;
      const barrelTarget = `/libs/${relInsideLibs}/${barrel.indexRel}`;
      allLibImports[barrelSpec] = barrelTarget;
      if (isBrowserAccessible) {
        browserLibImports[barrelSpec] = barrelTarget;
      }
    }
  }

  const baseConfigImports = isPlainObject(config.imports) ? cloneSafeObject(config.imports) : {};
  const mergedBrowserImports = { ...browserLibImports, ...baseConfigImports };

  const isWorkspace = Boolean(wsRaw || projectList.length > 0);

  return {
    rootDir,
    configPath: fs.existsSync(configPath) ? configPath : null,
    config,
    workspaceConfig: wsRaw,
    isWorkspace,
    scope,
    layout,
    appsDir: appsDirAbs,
    libsDir: libsDirAbs,
    packagesDir: packagesDirAbs,
    distDir: path.resolve(rootDir, layout.distDir),
    cache: cacheConfig,
    affected: affectedConfig,
    boundaries: boundariesConfig,
    targetDefaults,
    projects,
    projectList,
    libsByImportPath,
    browserLibImports,
    allLibImports,
    baseImports: mergedBrowserImports,
  };
}

/**
 * Returns browser-safe and full workspace library import maps from a loaded workspace.
 */
export function buildWorkspaceLibImports(workspace) {
  if (!workspace) {
    return { browserImports: {}, allLibImports: {}, libsByImportPath: Object.create(null) };
  }
  return {
    browserImports: { ...(workspace.browserLibImports || {}) },
    allLibImports: { ...(workspace.allLibImports || {}) },
    libsByImportPath: workspace.libsByImportPath || Object.create(null),
  };
}

/**
 * Resolves a workspace library bare specifier (e.g. `@workspace/erp-shared` or `@workspace/erp-shared/foo.ts`)
 * to its absolute disk path inside `libs/`.
 */
export function resolveWorkspaceLibSpecifier(workspace, specifier) {
  if (!workspace || typeof specifier !== 'string') return null;
  if (specifier.includes('\0') || specifier.includes('\\')) return null;
  const cleanSpec = specifier.split(/[?#]/, 1)[0].trim();
  if (!cleanSpec || cleanSpec.includes('\0') || cleanSpec.includes('\\')) return null;

  const direct = workspace.libsByImportPath?.[cleanSpec];
  if (direct && direct.isWorkspaceLib && direct.entryAbs && fs.existsSync(direct.entryAbs)) {
    return { project: direct, diskPath: direct.entryAbs };
  }

  const probeExts = ['.tsx', '.ts', '.js', '.mjs', '.jsx'];
  const libProjects = (workspace.projectList || [])
    .filter((proj) => proj.isWorkspaceLib && proj.importPath)
    .sort((a, b) => b.importPath.length - a.importPath.length);

  for (const proj of libProjects) {
    const prefix = `${proj.importPath}/`;
    if (!cleanSpec.startsWith(prefix)) continue;
    const sub = cleanSpec.slice(prefix.length);
    if (!sub || sub.includes('..') || sub.includes('\\') || sub.includes('\0')) return null;

    const isTrailingSlash = sub.endsWith('/');
    const baseCandidate = validateSafeDiskPath(proj.rootDir, path.resolve(proj.rootDir, sub));
    if (!baseCandidate) return null;

    if (!isTrailingSlash) {
      if (fs.existsSync(baseCandidate) && fs.statSync(baseCandidate).isFile()) {
        return { project: proj, diskPath: baseCandidate };
      }
      for (const ext of probeExts) {
        const cand = validateSafeDiskPath(proj.rootDir, baseCandidate + ext);
        if (cand && fs.existsSync(cand) && fs.statSync(cand).isFile()) {
          return { project: proj, diskPath: cand };
        }
      }
    }
    if (fs.existsSync(baseCandidate) && fs.statSync(baseCandidate).isDirectory()) {
      for (const ext of probeExts) {
        const idx = validateSafeDiskPath(proj.rootDir, path.join(baseCandidate, 'index' + ext));
        if (idx && fs.existsSync(idx) && fs.statSync(idx).isFile()) {
          return { project: proj, diskPath: idx };
        }
      }
    }
  }

  return null;
}

/**
 * Resolves a CLI positional argument that may be EITHER a registered workspace project name
 * (e.g. `demo`, `erp-web`, `erp-api`) OR a raw filesystem path (`./apps/demo`, `.`, `demo`).
 */
export function resolveProjectOrDir(workspace, targetArg, cwd = process.cwd()) {
  if (targetArg && workspace?.projects && Object.prototype.hasOwnProperty.call(workspace.projects, targetArg)) {
    const project = workspace.projects[targetArg];
    return { kind: 'project', project, dir: project.rootDir };
  }
  const dirArg = targetArg || 'demo';
  const resolved = path.resolve(cwd, dirArg);
  // Check if resolved path matches a registered project's rootDir
  if (workspace?.projectList) {
    for (const project of workspace.projectList) {
      if (sameDiskPath(project.rootDir, resolved)) {
        return { kind: 'project', project, dir: project.rootDir };
      }
    }
  }
  return { kind: 'dir', project: null, dir: resolved };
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

function hasDisallowedBrowserLibPath(libsRoot, targetPath) {
  const rel = toPosix(path.relative(libsRoot, targetPath));
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel) || rel.includes(':')) return true;
  const segments = rel.split('/').filter(Boolean);
  if (segments.length === 0) return true;
  for (const seg of segments) {
    if (seg.startsWith('.') || seg.includes(':')) return true;
  }
  const lower = segments[segments.length - 1].toLowerCase();
  return (
    FORBIDDEN_BROWSER_LIB_FILES.has(lower) ||
    lower.endsWith('.d.ts') ||
    lower.endsWith('.d.mts') ||
    TEST_OR_SPEC_FILE_RE.test(lower)
  );
}

/**
 * Determines whether a file inside `workspace.libsDir` may be exposed to browser clients
 * over `/libs/*` (dev server) or bundled into browser builds.
 * Rejects `runtime: "node"` libraries, intra-`libs/` symlink escapes, project manifests,
 * dot-segments/dotfiles, `.d.ts`, and test/spec files.
 */
export function isBrowserAccessibleLibFile(workspace, absFilePath) {
  if (!workspace || !absFilePath || !workspace.libsDir) return false;
  const resolved = path.resolve(absFilePath);
  if (!isPathInside(workspace.libsDir, resolved)) return false;
  if (hasDisallowedBrowserLibPath(workspace.libsDir, resolved)) return false;

  // Resolve symlinks (including intra-libs symlinks pointing to node libs or project.json)
  const realLibsDir = fs.existsSync(workspace.libsDir)
    ? resolveRealPathOrNearestAncestor(workspace.libsDir)
    : path.resolve(workspace.libsDir);
  const realTarget = resolveRealPathOrNearestAncestor(resolved);
  if (!realLibsDir || !realTarget) return false;
  if (!isPathInside(realLibsDir, realTarget)) return false;
  if (hasDisallowedBrowserLibPath(realLibsDir, realTarget)) return false;

  if (!workspace.isWorkspace) return true;

  const checkOwner = (candidatePath) => {
    const owner = findOwningProject(workspace, candidatePath);
    if (!owner || !owner.isWorkspaceLib || owner.projectType !== 'library') {
      return false;
    }
    return owner.runtime === 'browser' || owner.runtime === 'isomorphic';
  };

  if (!checkOwner(resolved)) return false;

  // Map realTarget back onto workspace.libsDir in case workspace root itself traverses a symlink (e.g. macOS /var -> /private/var)
  const relReal = path.relative(realLibsDir, realTarget);
  const canonicalUnderLibs = path.resolve(workspace.libsDir, relReal);
  return checkOwner(canonicalUnderLibs);
}

/**
 * Finds the most specific workspace project that owns `filePath` (either directly under its rootDir
 * or via an explicit test file / test directory mapping in `targets.test.options`).
 */
export function findOwningProject(workspace, filePath) {
  if (!workspace || !filePath) return null;
  const abs = path.resolve(workspace.rootDir, filePath);

  let best = null;
  for (const project of workspace.projectList) {
    if (isPathInside(project.rootDir, abs)) {
      if (!best || project.rootDir.length > best.rootDir.length) {
        best = project;
      }
    }
  }
  if (best) return best;

  // Check explicit `targets.test.options.files` exact matches first so specific file claims
  // always take precedence over broader `testDir` directory mappings regardless of project name order.
  for (const project of workspace.projectList) {
    const testOpts = project.targets?.test?.options;
    if (!testOpts || !Array.isArray(testOpts.files)) continue;
    for (const relFile of testOpts.files) {
      if (typeof relFile !== 'string' || !relFile.trim()) continue;
      if (sameDiskPath(path.resolve(workspace.rootDir, relFile.trim()), abs)) {
        return project;
      }
    }
  }

  // Then check explicit `testDirs` / `testDir` directory mappings (respecting `exclude`)
  let bestTestDirOwner = null;
  let bestTestDirLen = -1;
  for (const project of workspace.projectList) {
    const testOpts = project.targets?.test?.options;
    if (!testOpts) continue;
    if (isFileExcludedByTestOpts(workspace.rootDir, abs, testOpts)) continue;
    const testDirs = Array.isArray(testOpts.testDirs)
      ? testOpts.testDirs
      : typeof testOpts.testDir === 'string'
        ? [testOpts.testDir]
        : [];
    for (const relTestDir of testDirs) {
      if (typeof relTestDir !== 'string' || !relTestDir.trim()) continue;
      const absTestDir = path.resolve(workspace.rootDir, relTestDir.trim());
      if (isPathInside(absTestDir, abs) && absTestDir.length > bestTestDirLen) {
        bestTestDirOwner = project;
        bestTestDirLen = absTestDir.length;
      }
    }
  }

  return bestTestDirOwner;
}

/**
 * Looks up a specific project and target configuration, throwing a clear diagnostic if missing.
 */
export function resolveProjectTarget(workspace, projectName, targetName) {
  const project =
    workspace?.projects && Object.hasOwn(workspace.projects, projectName)
      ? workspace.projects[projectName]
      : null;
  if (!project) {
    const avail = (workspace?.projectList || []).map((p) => p.name).join(', ') || '(none)';
    throw new Error(`Unknown workspace project "${projectName}". Available projects: ${avail}`);
  }
  const target =
    project.targets && Object.hasOwn(project.targets, targetName)
      ? project.targets[targetName]
      : null;
  if (!target) {
    const availTargets = Object.keys(project.targets || {}).join(', ') || '(none)';
    throw new Error(
      `Project "${projectName}" does not define target "${targetName}". Available targets: ${availTargets}`
    );
  }
  return { project, target };
}

function safeRealpathOrResolved(p) {
  const resolved = path.resolve(p);
  try {
    return fs.realpathSync(resolved);
  } catch {
    return resolved;
  }
}

function isInsideOrReal(rootPath, targetPath) {
  if (!rootPath || !targetPath) return false;
  if (isPathInside(rootPath, targetPath)) return true;
  return isPathInside(safeRealpathOrResolved(rootPath), safeRealpathOrResolved(targetPath));
}

function sameDiskPathOrReal(a, b) {
  if (!a || !b) return false;
  if (sameDiskPath(a, b)) return true;
  return sameDiskPath(safeRealpathOrResolved(a), safeRealpathOrResolved(b));
}

function isBlockedNodePackageSubpath(subPosix) {
  if (typeof subPosix !== 'string') return true;
  const cleaned = path.posix.normalize('/' + subPosix.replace(/\\/g, '/')).replace(/^\/+/, '');
  const segs = cleaned.split('/').filter(Boolean);
  if (segs.length === 0) return true;
  const pkg = segs[0].toLowerCase();
  if (pkg === 'server' || pkg === 'orm' || pkg === 'cli') {
    return true;
  }
  if ((pkg === 'devtools' || pkg === 'admin') && (segs[1] || '').toLowerCase() !== 'client') {
    return true;
  }
  return false;
}

/**
 * Builds `compileScss` options (`rootDir`, `aliases`, `allowedAliasRoots`, `validateTarget`)
 * for compiling an SCSS entry inside a Nulweld workspace or standalone app mount.
 *
 * Allows relative `@use`/`@import` paths staying strictly inside `workspaceRoot` (e.g.
 * `../../libs/ui/styles/theme`) as well as workspace library & `nulweld.json` import-map
 * specifiers (e.g. `@projectl/fantasy-ui/styles/theme`), while preserving strict realpath
 * containment and blocking `runtime: "node"` workspace projects, Node-only packages, and dotfiles.
 */
export function buildScssCompileOptions({
  filePath,
  mountRoot = null,
  workspaceRoot = null,
  workspace = null,
  workspaceLoadFailed = false,
  appDir = null,
  libsDir = null,
  packagesDir = null,
  appVendorDir = null,
  rootVendorDir = null,
  imports = null,
} = {}) {
  const resolvedFile = filePath ? path.resolve(filePath) : null;
  const resolvedMount = path.resolve(mountRoot || (resolvedFile ? path.dirname(resolvedFile) : process.cwd()));
  const resolvedWsRoot = workspaceRoot
    ? path.resolve(workspaceRoot)
    : workspace?.rootDir
      ? path.resolve(workspace.rootDir)
      : null;
  const resolvedAppDir = appDir ? path.resolve(appDir) : null;
  const resolvedLibsDir = libsDir
    ? path.resolve(libsDir)
    : workspace?.libsDir
      ? path.resolve(workspace.libsDir)
      : resolvedWsRoot
        ? path.join(resolvedWsRoot, 'libs')
        : null;
  const resolvedPackagesDir = packagesDir
    ? path.resolve(packagesDir)
    : workspace?.packagesDir
      ? path.resolve(workspace.packagesDir)
      : null;

  const isVendorOrNpmMount =
    sameDiskPathOrReal(resolvedMount, appVendorDir) ||
    sameDiskPathOrReal(resolvedMount, rootVendorDir) ||
    path.basename(resolvedMount).toLowerCase() === 'node_modules';

  const canUseWorkspaceRoot = Boolean(
    !workspaceLoadFailed &&
      resolvedWsRoot &&
      !isVendorOrNpmMount &&
      isInsideOrReal(resolvedWsRoot, resolvedMount) &&
      (!resolvedFile || isInsideOrReal(resolvedWsRoot, resolvedFile)),
  );

  const scssRootDir = canUseWorkspaceRoot ? resolvedWsRoot : resolvedMount;
  const aliases = Object.create(null);
  const allowedAliasRootSet = new Set();

  if (canUseWorkspaceRoot) {
    // 1. Registered browser / isomorphic workspace libraries (`project.json` `importPath`)
    for (const proj of workspace?.projectList || []) {
      if (!proj.isWorkspaceLib || !proj.importPath) continue;
      if (proj.runtime === 'node') continue;
      if (FORBIDDEN_KEYS.has(proj.importPath)) continue;
      const safeProjRoot = validateSafeDiskPath(scssRootDir, proj.rootDir);
      if (!safeProjRoot) continue;
      aliases[`${proj.importPath}/`] = safeProjRoot;
      if (proj.entryAbs && /\.(scss|css)$/i.test(proj.entryAbs)) {
        const safeEntry = validateSafeDiskPath(safeProjRoot, proj.entryAbs);
        if (safeEntry) aliases[proj.importPath] = safeEntry;
      } else {
        aliases[proj.importPath] = safeProjRoot;
      }
    }

    // 2. Explicit import-map entries (`nulweld.json` `imports` / resolved browser imports)
    if (imports && typeof imports === 'object') {
      for (const [spec, rawTarget] of Object.entries(imports)) {
        if (!spec || FORBIDDEN_KEYS.has(spec) || typeof rawTarget !== 'string') continue;
        const target = rawTarget.trim();
        if (!target || /^(?:https?:|data:|\/\/)/i.test(target) || target.startsWith('/__npm/')) {
          continue;
        }
        let diskTarget = null;
        let extraAllowedRoot = null;
        if (target.startsWith('/libs/') && resolvedLibsDir) {
          const sub = target.slice('/libs/'.length);
          diskTarget = validateSafeDiskPath(resolvedLibsDir, path.resolve(resolvedLibsDir, sub));
          if (diskTarget && !isInsideOrReal(scssRootDir, diskTarget)) {
            diskTarget = null;
          }
          if (diskTarget && workspace?.isWorkspace) {
            const owner = findOwningProject(workspace, diskTarget);
            if (owner && owner.runtime === 'node') {
              diskTarget = null;
            }
          }
        } else if (target.startsWith('/packages/') && resolvedPackagesDir) {
          const sub = target.slice('/packages/'.length);
          if (!isBlockedNodePackageSubpath(sub)) {
            const safePkgTarget = validateSafeDiskPath(resolvedPackagesDir, path.resolve(resolvedPackagesDir, sub));
            if (safePkgTarget) {
              const realPkgRoot = safeRealpathOrResolved(resolvedPackagesDir);
              const realPkgTarget = safeRealpathOrResolved(safePkgTarget);
              const relFromRealPkg = isPathInside(realPkgRoot, realPkgTarget)
                ? toPosix(path.relative(realPkgRoot, realPkgTarget))
                : '';
              if (relFromRealPkg && !isBlockedNodePackageSubpath(relFromRealPkg)) {
                diskTarget = safePkgTarget;
                if (!isInsideOrReal(scssRootDir, diskTarget)) {
                  let narrowedRoot = diskTarget;
                  try {
                    if (fs.existsSync(diskTarget) && fs.statSync(diskTarget).isFile()) {
                      narrowedRoot = path.dirname(diskTarget);
                    }
                  } catch {}
                  extraAllowedRoot = narrowedRoot;
                }
              }
            }
          }
        } else if (target.startsWith('/vendor/')) {
          const sub = target.slice('/vendor/'.length);
          const appHit = appVendorDir
            ? validateSafeDiskPath(appVendorDir, path.resolve(appVendorDir, sub))
            : null;
          const rootHit = rootVendorDir
            ? validateSafeDiskPath(rootVendorDir, path.resolve(rootVendorDir, sub))
            : null;
          const cand = appHit && fs.existsSync(appHit) ? appHit : rootHit;
          if (cand && isInsideOrReal(scssRootDir, cand)) {
            diskTarget = cand;
          }
        } else if (target.startsWith('/')) {
          const base = resolvedAppDir || scssRootDir;
          const sub = target.slice(1);
          const cand = validateSafeDiskPath(base, path.resolve(base, sub));
          if (cand && isInsideOrReal(scssRootDir, cand)) {
            diskTarget = cand;
          }
        }
        if (!diskTarget) continue;

        const isDirOrStyle =
          target.endsWith('/') ||
          /\.(scss|css)$/i.test(diskTarget) ||
          (fs.existsSync(diskTarget) && fs.statSync(diskTarget).isDirectory());
        if (!isDirOrStyle) continue;

        aliases[spec] = diskTarget;
        if (extraAllowedRoot) {
          allowedAliasRootSet.add(extraAllowedRoot);
        }
      }
    }
  }

  const allowedAliasRoots = Array.from(allowedAliasRootSet);
  const realScssRoot = safeRealpathOrResolved(scssRootDir);
  const realAliasRoots = allowedAliasRoots.map((r) => safeRealpathOrResolved(r));
  const containmentRoots = [realScssRoot, ...realAliasRoots];
  const realWsRoot = workspace?.isWorkspace ? safeRealpathOrResolved(workspace.rootDir) : null;
  const realPackagesRoot = resolvedPackagesDir ? safeRealpathOrResolved(resolvedPackagesDir) : null;

  const validateTarget = (realCandidate, specifier) => {
    let matchedRoot = null;
    for (const root of containmentRoots) {
      if (isPathInside(root, realCandidate)) {
        if (!matchedRoot || root.length > matchedRoot.length) {
          matchedRoot = root;
        }
      }
    }
    if (!matchedRoot) {
      throw new Error(`SCSS import blocked: "${specifier}" escapes allowed root`);
    }
    const relFromMatched = toPosix(path.relative(matchedRoot, realCandidate));
    if (relFromMatched && relFromMatched.split('/').some((seg) => seg.startsWith('.'))) {
      throw new Error(`SCSS import blocked: "${specifier}" targets a hidden path`);
    }

    if (realPackagesRoot && isPathInside(realPackagesRoot, realCandidate)) {
      const relFromPkg = toPosix(path.relative(realPackagesRoot, realCandidate));
      if (relFromPkg && isBlockedNodePackageSubpath(relFromPkg)) {
        throw new Error(`SCSS import blocked: "${specifier}" targets Node-only package`);
      }
    }

    if (workspace?.isWorkspace && realWsRoot && isPathInside(realWsRoot, realCandidate)) {
      const canonical = path.resolve(workspace.rootDir, path.relative(realWsRoot, realCandidate));
      const relFromWs = toPosix(path.relative(workspace.rootDir, canonical));
      if (relFromWs && relFromWs.split('/').some((seg) => seg.startsWith('.'))) {
        throw new Error(`SCSS import blocked: "${specifier}" targets a hidden path`);
      }
      const owner = findOwningProject(workspace, canonical);
      if (owner && owner.runtime === 'node') {
        throw new Error(
          `SCSS import blocked: "${specifier}" targets Node-only workspace project "${owner.name}"`,
        );
      }
    }
  };

  return {
    rootDir: scssRootDir,
    aliases,
    allowedAliasRoots,
    validateTarget,
  };
}
