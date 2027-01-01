/**
 * Git-based change detection & reverse-graph affected project computation for `@nulweld/cli`.
 * Zero external dependencies.
 */

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { isPathInside, toPosix } from './utils.mjs';
import { findOwningProject } from './workspace.mjs';

function safeRealpathOrResolve(p) {
  const resolved = path.resolve(p);
  try {
    return fs.realpathSync(resolved);
  } catch {
    return resolved;
  }
}

/**
 * Root directories whose contents feed every project's task hash (`vendor/` is a cache input) or
 * are exercised by workspace-wide tooling and tests (`scripts/`). A change there affects everything.
 */
const GLOBAL_AFFECT_ALL_DIRS = ['vendor/', 'scripts/'];

const GLOBAL_AFFECT_ALL_FILES = new Set([
  'nulweld.json',
  'nulweld.lock.json',
  'nulweld.lint.mjs',
  'package.json',
  'tsconfig.json',
]);

function assertSafeGitRef(ref, label) {
  if (ref === null || ref === undefined) return null;
  const trimmed = String(ref).trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('-') || /[\x00-\x1f\x7f\s]/.test(trimmed)) {
    throw new Error(`Invalid git ${label} ref "${ref}".`);
  }
  return trimmed;
}

function runGit(cwd, args) {
  return spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    maxBuffer: 64 * 1024 * 1024,
  });
}

function refExists(cwd, ref) {
  if (!ref || ref.startsWith('-')) return false;
  const res = runGit(cwd, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
  return res.status === 0;
}

function toWorkspaceRelativePosix(gitTopLevel, workspaceRoot, gitRelPath) {
  if (!gitRelPath) return null;
  const abs = path.resolve(gitTopLevel, gitRelPath);
  if (!isPathInside(workspaceRoot, abs)) return null;
  const rel = toPosix(path.relative(workspaceRoot, abs));
  return rel || null;
}

/**
 * Collects workspace-relative POSIX paths of changed files between `base` and `head`
 * plus uncommitted working-tree & untracked files (when `head === 'HEAD'`).
 */
export function getChangedFiles(
  workspaceRoot,
  { base = null, head = 'HEAD', files = null, explicitBase = false, explicitHead = false } = {}
) {
  const safeBase = assertSafeGitRef(base, 'base');
  const safeHead = assertSafeGitRef(head, 'head') || 'HEAD';

  if (Array.isArray(files)) {
    const absWorkspaceRoot = safeRealpathOrResolve(workspaceRoot);
    const resolvedRoot = path.resolve(workspaceRoot);
    const normalizedSet = new Set();
    for (const rawFile of files) {
      if (typeof rawFile !== 'string' || !rawFile.trim()) continue;
      const trimmed = rawFile.trim();
      const absCandidate = path.isAbsolute(trimmed)
        ? path.resolve(trimmed)
        : path.resolve(resolvedRoot, trimmed.replace(/\\/g, '/'));
      if (isPathInside(resolvedRoot, absCandidate)) {
        const rel = toPosix(path.relative(resolvedRoot, absCandidate));
        if (rel) normalizedSet.add(rel);
      } else {
        const realCand = safeRealpathOrResolve(absCandidate);
        if (isPathInside(absWorkspaceRoot, realCand)) {
          const rel = toPosix(path.relative(absWorkspaceRoot, realCand));
          if (rel) normalizedSet.add(rel);
        }
      }
    }
    return {
      isGitRepo: true,
      fallbackAll: false,
      base: safeBase || 'manual',
      head: safeHead,
      files: [...normalizedSet].sort(),
      warning: null,
    };
  }

  const insideCheck = runGit(workspaceRoot, ['rev-parse', '--is-inside-work-tree']);
  if (insideCheck.status !== 0 || String(insideCheck.stdout || '').trim() !== 'true') {
    return {
      isGitRepo: false,
      fallbackAll: true,
      base: safeBase || 'main',
      head: safeHead,
      files: [],
      warning: 'Not inside a Git repository; treating all workspace projects as affected.',
    };
  }

  const topLevelRes = runGit(workspaceRoot, ['rev-parse', '--show-toplevel']);
  const gitTopLevel =
    topLevelRes.status === 0 && String(topLevelRes.stdout || '').trim()
      ? safeRealpathOrResolve(String(topLevelRes.stdout).trim())
      : safeRealpathOrResolve(workspaceRoot);
  const absWorkspaceRoot = safeRealpathOrResolve(workspaceRoot);

  const changed = new Set();
  const addGitPath = (rawPath) => {
    const rel = toWorkspaceRelativePosix(gitTopLevel, absWorkspaceRoot, rawPath);
    if (rel) changed.add(rel);
  };

  let effectiveBase = safeBase;
  let warning = null;
  let fallbackAll = false;

  if (explicitHead && !refExists(workspaceRoot, safeHead)) {
    throw new Error(`Git head ref "${safeHead}" does not exist.`);
  }

  if (effectiveBase && !refExists(workspaceRoot, effectiveBase)) {
    if (explicitBase) {
      throw new Error(`Git base ref "${safeBase}" does not exist.`);
    }
    // Graceful fallback when default base (e.g. `main`) is missing locally (common in CI detached checkouts)
    if (refExists(workspaceRoot, `origin/${effectiveBase}`)) {
      effectiveBase = `origin/${effectiveBase}`;
    } else if (refExists(workspaceRoot, 'master')) {
      effectiveBase = 'master';
    } else if (refExists(workspaceRoot, 'origin/master')) {
      effectiveBase = 'origin/master';
    } else if (!refExists(workspaceRoot, 'HEAD')) {
      effectiveBase = null;
      warning = `Git repository has no commits yet; scanning untracked/staged files.`;
    } else {
      effectiveBase = null;
      fallbackAll = true;
      warning = `Git default base ref "${safeBase}" not found; treating all workspace projects as affected.`;
    }
  }

  // Only diff committed ranges when `effectiveBase !== safeHead` so `--base v1 --head v1`
  // does not accidentally diff `v1` against the local working tree.
  // Pass `--no-renames` so committed cross-project renames emit BOTH old and new paths.
  if (!fallbackAll && effectiveBase && effectiveBase !== safeHead) {
    if (!refExists(workspaceRoot, safeHead)) {
      fallbackAll = true;
      warning = `Git head ref "${safeHead}" could not be resolved; treating all workspace projects as affected.`;
    } else {
      const diffRes = runGit(workspaceRoot, [
        '-c',
        'core.quotepath=false',
        'diff',
        '--name-only',
        '--no-renames',
        '-z',
        `${effectiveBase}...${safeHead}`,
        '--',
      ]);
      if (diffRes.status === 0) {
        for (const token of String(diffRes.stdout || '').split('\0')) {
          if (token) addGitPath(token);
        }
      } else {
        fallbackAll = true;
        warning = `Git diff failed for "${effectiveBase}...${safeHead}" (e.g. shallow clone or no merge base); treating all workspace projects as affected.`;
      }
    }
  }

  // Always include unstaged, staged, renamed (both old & new paths), and untracked files when targeting HEAD
  if (safeHead === 'HEAD') {
    const statusRes = runGit(workspaceRoot, [
      '-c',
      'core.quotepath=false',
      'status',
      '--porcelain',
      '-uall',
      '-z',
    ]);
    if (statusRes.status === 0) {
      const tokens = String(statusRes.stdout || '').split('\0');
      for (let i = 0; i < tokens.length; i++) {
        const entry = tokens[i];
        if (!entry || entry.length < 4) continue;
        const x = entry[0];
        const y = entry[1];
        const filePath = entry.slice(3);
        if (filePath) addGitPath(filePath);
        // In `-z` porcelain format, renames/copies (`R` / `C`) emit `XY new\0old\0`
        if (x === 'R' || x === 'C' || y === 'R' || y === 'C') {
          const origPath = tokens[i + 1];
          if (origPath) {
            addGitPath(origPath);
            i++;
          }
        }
      }
    } else {
      fallbackAll = true;
      warning = 'Git status failed; treating all workspace projects as affected.';
    }
  }

  return {
    isGitRepo: true,
    fallbackAll,
    base: effectiveBase || safeHead,
    head: safeHead,
    files: [...changed].sort(),
    warning,
  };
}

/**
 * Computes directly touched and transitively affected workspace projects via reverse-BFS on `graph.dependents`.
 */
export function computeAffectedProjects(workspace, graph, { base = null, head = 'HEAD', files = null } = {}) {
  const hasExplicitBase = Boolean(base !== null && base !== undefined && String(base).trim());
  const hasExplicitHead = Boolean(head !== null && head !== undefined && String(head).trim() && String(head).trim() !== 'HEAD');
  const defaultBase = hasExplicitBase ? base : (workspace.affected?.defaultBase || 'main');
  const changeInfo = getChangedFiles(workspace.rootDir, {
    base: defaultBase,
    head,
    files,
    explicitBase: hasExplicitBase,
    explicitHead: hasExplicitHead,
  });

  if (!changeInfo.isGitRepo || changeInfo.fallbackAll) {
    const all = workspace.projectList.map((p) => p.name);
    return {
      ...changeInfo,
      affectsAll: true,
      touchedProjects: all,
      affectedProjects: all,
    };
  }

  let affectsAll = false;
  const touched = new Set();

  for (const relFile of changeInfo.files) {
    const matchKey = process.platform === 'win32' ? relFile.toLowerCase() : relFile;
    if (GLOBAL_AFFECT_ALL_FILES.has(matchKey)) {
      affectsAll = true;
      break;
    }
    if (GLOBAL_AFFECT_ALL_DIRS.some((dir) => matchKey.startsWith(dir))) {
      affectsAll = true;
      break;
    }
    const owner = findOwningProject(workspace, path.join(workspace.rootDir, relFile));
    // The CLI holds the TSX/SCSS compilers and the builder that produce every project's output,
    // and its fingerprint is part of every task hash: a change to it affects every project.
    if (owner && owner.isOfficialPackage && owner.name === 'cli') {
      affectsAll = true;
      break;
    }
    if (owner) {
      touched.add(owner.name);
    }
  }

  if (affectsAll) {
    const all = workspace.projectList.map((p) => p.name);
    return {
      ...changeInfo,
      affectsAll: true,
      touchedProjects: all,
      affectedProjects: all,
    };
  }

  // Reverse BFS: any project depending on a touched project is also affected
  const affected = new Set(touched);
  const queue = [...touched];
  while (queue.length > 0) {
    const cur = queue.shift();
    const revDeps = graph.dependents[cur] || new Set();
    for (const dependent of revDeps) {
      if (!affected.has(dependent)) {
        affected.add(dependent);
        queue.push(dependent);
      }
    }
  }

  return {
    ...changeInfo,
    affectsAll: false,
    touchedProjects: [...touched].sort(),
    affectedProjects: [...affected].sort(),
  };
}
