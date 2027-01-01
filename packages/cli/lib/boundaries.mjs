/**
 * Shared Workspace Module Boundary Engine for `@nulweld/cli` (`audit` & `lint`).
 * Enforces Nx-style app/lib isolation, declared SSR target links, public `importPath`
 * discipline, runtime containment (`browser` vs `node` vs `isomorphic`), and tag rules.
 * Zero external dependencies.
 */

import path from 'node:path';
import { buildProjectGraph } from './graph.mjs';
import { findOwningProject } from './workspace.mjs';
import { toPosix } from './utils.mjs';

function isClientSubdir(relPath) {
  return /^packages\/[^/]+\/client\//.test(relPath);
}

/**
 * Linear-time `*`-wildcard tag matcher (supporting `'*'`, exact tags, and glob tags like `'scope:*'`).
 * Zero dynamic RegExp construction (ReDoS-free).
 */
function matchesBoundaryTag(pattern, tag) {
  if (typeof pattern !== 'string' || typeof tag !== 'string') return false;
  if (pattern === '*') return true;
  if (!pattern.includes('*')) return pattern === tag;
  const parts = pattern.split('*');
  let pos = 0;
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (i === 0) {
      if (!tag.startsWith(part)) return false;
      pos = part.length;
    } else if (i === parts.length - 1) {
      if (part.length > 0) {
        return tag.length - pos >= part.length && tag.endsWith(part);
      }
      return true;
    } else if (part.length > 0) {
      const idx = tag.indexOf(part, pos);
      if (idx === -1) return false;
      pos = idx + part.length;
    }
  }
  return true;
}

function tagSetMatchesPattern(tagSet, pattern) {
  if (typeof pattern !== 'string') return false;
  if (pattern === '*') return true;
  if (!pattern.includes('*')) return tagSet.has(pattern);
  for (const tag of tagSet) {
    if (matchesBoundaryTag(pattern, tag)) return true;
  }
  return false;
}

function matchesDeclaredSsrEntry(sourceProj, targetProj, resolvedPath) {
  if (!sourceProj?.ssr || !targetProj) return false;
  if (sourceProj.runtime !== 'node' || targetProj.runtime !== 'browser') return false;
  if (sourceProj.ssr.project !== targetProj.name) return false;
  if (!sourceProj.ssr.entryAbs || !resolvedPath) return false;
  const normA = path.resolve(sourceProj.ssr.entryAbs);
  const normB = path.resolve(resolvedPath);
  if (process.platform === 'win32') {
    return normA.toLowerCase() === normB.toLowerCase();
  }
  return normA === normB;
}

/**
 * Determines whether a file is allowed to import `node:*` built-ins using workspace project metadata
 * when available (returning `null` when the file is outside any registered workspace project so
 * `audit.mjs` can fall back cleanly to legacy prefix rules).
 */
export function isNodeAllowedByWorkspace(workspace, absFilePath, relPath, ext) {
  if (!workspace?.isWorkspace) return null;
  const posix = toPosix(relPath);
  if (isClientSubdir(posix)) return false;
  if (posix === 'packages/styles/sync-styles.mjs') return true;
  if (ext === '.tsx' || ext === '.jsx') return false;

  const owner = findOwningProject(workspace, absFilePath);
  if (!owner) return null;

  // Test files inside a workspace project (e.g. `*.test.mjs`, `*.test.ts`, `*.spec.ts`) execute in Node
  if (/\.(?:test|spec)\.(?:mjs|js|ts|mts|cjs)$/i.test(posix)) {
    return true;
  }

  return owner.runtime === 'node';
}

/**
 * Determines whether token-only CSS/SCSS enforcement applies to a file in a workspace.
 * Enforced for browser apps (`apps/*` with `runtime: browser`) and `packages/{devtools,admin}/client/`.
 */
export function isTokenEnforcedByWorkspace(workspace, absFilePath, relPath) {
  if (!workspace?.isWorkspace) return null;
  const posix = toPosix(relPath);
  if (posix.startsWith('packages/devtools/client/') || posix.startsWith('packages/admin/client/')) {
    return true;
  }
  const owner = findOwningProject(workspace, absFilePath);
  if (!owner) return null;
  return owner.projectType === 'application' && owner.runtime === 'browser';
}

/**
 * Validates all cross-project imports in `workspace` against architectural & tag boundary rules.
 */
export function checkWorkspaceBoundaries(workspace, { graph = null, projects = null } = {}) {
  const violations = [];
  if (!workspace?.isWorkspace || !workspace.boundaries?.enforce) {
    return { ok: true, violations };
  }

  const resolvedGraph = graph || buildProjectGraph(workspace);
  const filterSet = Array.isArray(projects) && projects.length > 0 ? new Set(projects) : null;
  const rules = Array.isArray(workspace.boundaries.rules) ? workspace.boundaries.rules : [];

  for (const edge of resolvedGraph.importEdges) {
    if (filterSet && !filterSet.has(edge.source)) continue;

    // Skip test files and standalone Node build tooling scripts (e.g. `packages/styles/sync-styles.mjs`)
    // when enforcing production app/lib import boundaries.
    if (/\.(?:test|spec)\.(?:mjs|js|ts|mts|cjs|tsx|jsx)$/i.test(edge.file) || edge.file === 'packages/styles/sync-styles.mjs') {
      continue;
    }

    const sourceProj = workspace.projects[edge.source];
    const targetProj = workspace.projects[edge.target];
    if (!sourceProj || !targetProj) continue;

    const isAllowedSsrBridge = matchesDeclaredSsrEntry(sourceProj, targetProj, edge.resolvedPath);

    // 1. Application -> Application isolation (except declared Node -> Browser `ssr.entry`)
    if (sourceProj.projectType === 'application' && targetProj.projectType === 'application') {
      if (!isAllowedSsrBridge) {
        violations.push({
          type: 'boundary_app_to_app',
          rule: 'nulweld/enforce-module-boundaries',
          project: sourceProj.name,
          targetProject: targetProj.name,
          file: edge.file,
          line: edge.line,
          specifier: edge.specifier,
          message: `Application "${sourceProj.name}" cannot import from application "${targetProj.name}" ("${edge.specifier}") at ${edge.file}:${edge.line}. Extract shared code to a library under libs/ or declare an explicit ssr entry in project.json.`,
        });
        continue;
      }
      // Fall through to tag-based boundary rules (step 5) so scope constraints still govern SSR bridges.
    }

    // 2. Library -> Application is always forbidden
    if (sourceProj.projectType === 'library' && targetProj.projectType === 'application') {
      violations.push({
        type: 'boundary_lib_to_app',
        rule: 'nulweld/enforce-module-boundaries',
        project: sourceProj.name,
        targetProject: targetProj.name,
        file: edge.file,
        line: edge.line,
        specifier: edge.specifier,
        message: `Library "${sourceProj.name}" cannot depend on application "${targetProj.name}" ("${edge.specifier}") at ${edge.file}:${edge.line}.`,
      });
      continue;
    }

    if (!isAllowedSsrBridge) {
      // 3. Enforce public `importPath` for cross-project library imports
      //    (Official intra-repo `packages/*` runtime files intentionally use relative imports per Hard Rule #3,
      //     and Node apps may bootstrap `packages/server/register.mjs` before the bare-specifier hook is active.)
      const isIntraOfficialPackages = sourceProj.isOfficialPackage && targetProj.isOfficialPackage;
      const isRegisterBootstrap =
        sourceProj.runtime === 'node' &&
        targetProj.isOfficialPackage &&
        edge.specifier.endsWith('packages/server/register.mjs');
      if (
        !edge.viaImportPath &&
        targetProj.projectType === 'library' &&
        targetProj.importPath &&
        !isIntraOfficialPackages &&
        !isRegisterBootstrap
      ) {
        violations.push({
          type: 'boundary_deep_relative_import',
          rule: 'nulweld/enforce-module-boundaries',
          project: sourceProj.name,
          targetProject: targetProj.name,
          file: edge.file,
          line: edge.line,
          specifier: edge.specifier,
          message: `Project "${sourceProj.name}" must import library "${targetProj.name}" via "${targetProj.importPath}" instead of relative path "${edge.specifier}" at ${edge.file}:${edge.line}.`,
        });
      }

      // 4. Runtime boundary containment (`browser` !-> `node`, `isomorphic` !-> `node|browser`)
      if (!edge.typeOnly) {
        const sourceIsClientSubdir = isClientSubdir(edge.file);
        const effectiveSourceRuntime = sourceIsClientSubdir ? 'browser' : sourceProj.runtime;
        if (effectiveSourceRuntime === 'browser' && targetProj.runtime === 'node') {
          violations.push({
            type: 'boundary_runtime_mismatch',
            rule: 'nulweld/enforce-module-boundaries',
            project: sourceProj.name,
            targetProject: targetProj.name,
            file: edge.file,
            line: edge.line,
            specifier: edge.specifier,
            message: `Browser project "${sourceProj.name}" cannot import Node-only project "${targetProj.name}" ("${edge.specifier}") at ${edge.file}:${edge.line}.`,
          });
        } else if (effectiveSourceRuntime === 'isomorphic' && targetProj.runtime !== 'isomorphic') {
          violations.push({
            type: 'boundary_runtime_mismatch',
            rule: 'nulweld/enforce-module-boundaries',
            project: sourceProj.name,
            targetProject: targetProj.name,
            file: edge.file,
            line: edge.line,
            specifier: edge.specifier,
            message: `Isomorphic project "${sourceProj.name}" can only import isomorphic libraries, not ${targetProj.runtime} project "${targetProj.name}" ("${edge.specifier}") at ${edge.file}:${edge.line}.`,
          });
        }
      }
    }

    // 5. Tag-based module boundary rules from `nulweld.json`
    const sourceTags = new Set(sourceProj.tags);
    if (isClientSubdir(edge.file)) {
      sourceTags.delete('runtime:node');
      sourceTags.add('runtime:browser');
    }
    const targetTags = new Set(targetProj.tags);

    for (const rule of rules) {
      if (!rule || typeof rule.sourceTag !== 'string') continue;
      if (!tagSetMatchesPattern(sourceTags, rule.sourceTag)) continue;

      // Type-only imports may still reference shared types, but runtime rules only apply to runtime imports
      const isRuntimeRule = rule.sourceTag.startsWith('runtime:');
      if (isRuntimeRule && edge.typeOnly) continue;

      if (Array.isArray(rule.notDependOnLibsWithTags) && rule.notDependOnLibsWithTags.length > 0) {
        const forbiddenHit = rule.notDependOnLibsWithTags.find((t) => tagSetMatchesPattern(targetTags, t));
        if (forbiddenHit) {
          violations.push({
            type: 'boundary_tag_constraint',
            rule: 'nulweld/enforce-module-boundaries',
            project: sourceProj.name,
            targetProject: targetProj.name,
            file: edge.file,
            line: edge.line,
            specifier: edge.specifier,
            message: `Boundary rule violated at ${edge.file}:${edge.line}: projects tagged "${rule.sourceTag}" (${sourceProj.name}) cannot depend on projects tagged "${forbiddenHit}" (${targetProj.name}).`,
          });
        }
      }

      if (Array.isArray(rule.onlyDependOnLibsWithTags) && rule.onlyDependOnLibsWithTags.length > 0) {
        const allowedHit = rule.onlyDependOnLibsWithTags.some((t) => tagSetMatchesPattern(targetTags, t));
        if (!allowedHit) {
          violations.push({
            type: 'boundary_tag_constraint',
            rule: 'nulweld/enforce-module-boundaries',
            project: sourceProj.name,
            targetProject: targetProj.name,
            file: edge.file,
            line: edge.line,
            specifier: edge.specifier,
            message: `Boundary rule violated at ${edge.file}:${edge.line}: projects tagged "${rule.sourceTag}" (${sourceProj.name}) can only depend on tags [${rule.onlyDependOnLibsWithTags.join(', ')}], but "${targetProj.name}" has tags [${targetProj.tags.join(', ')}].`,
          });
        }
      }
    }
  }

  return { ok: violations.length === 0, violations };
}
