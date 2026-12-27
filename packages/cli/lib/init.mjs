/**
 * Workspace-first project scaffolding (`init`) for Nulweld.
 * Every initialized project is a structured `apps/` + `libs/` workspace with `nulweld.json`,
 * `project.json`, zero external dependencies, tokens-only SCSS, and collocated tests.
 * Users choose their starting preset: `fullstack`, `frontend`, `backend`, or `empty`.
 */

import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { CLI_PACKAGE_DIR } from './constants.mjs';
import { validateSafeDiskPath } from './utils.mjs';
import {
  BASE_BROWSER_IMPORTS,
  VALID_RENDER_MODES,
  buildBackendAppFiles,
  buildFrontendAppFiles,
  buildFullstackWebAppFiles,
  buildSharedTasksLibFiles,
  sanitizeProjectName,
} from './generate.mjs';
import { buildConsumerAiFiles } from './ai.mjs';
import {
  GLYPHS,
  createStyler,
  formatCard,
  formatRailEnd,
  formatRailLine,
  formatRailStart,
  formatRailStep,
  getNulweldVersion,
  supportsColor,
} from './terminal.mjs';

export const VALID_INIT_TEMPLATES = Object.freeze(['fullstack', 'frontend', 'backend', 'empty']);
export const VALID_INIT_PRESETS = VALID_INIT_TEMPLATES;
export { VALID_RENDER_MODES };

const FORBIDDEN_PACKAGE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const IS_INSTALLED_VIA_NPM = CLI_PACKAGE_DIR.split(path.sep).some(
  (seg) => seg.toLowerCase() === 'node_modules',
);

function buildPresetNpmManifestDeps(preset) {
  const ver = `^${getNulweldVersion()}`;
  const devDependencies = { '@nulweld/cli': ver };
  if (preset === 'frontend') {
    return {
      dependencies: {
        '@nulweld/web': ver,
        '@nulweld/router': ver,
        '@nulweld/i18n': ver,
        '@nulweld/components': ver,
        '@nulweld/styles': ver,
      },
      devDependencies,
    };
  }
  if (preset === 'backend') {
    return {
      dependencies: {
        '@nulweld/server': ver,
        '@nulweld/orm': ver,
        '@nulweld/schema': ver,
        '@nulweld/devtools': ver,
      },
      devDependencies,
    };
  }
  if (preset === 'fullstack') {
    return {
      dependencies: {
        '@nulweld/web': ver,
        '@nulweld/router': ver,
        '@nulweld/i18n': ver,
        '@nulweld/http': ver,
        '@nulweld/schema': ver,
        '@nulweld/components': ver,
        '@nulweld/styles': ver,
        '@nulweld/orm': ver,
        '@nulweld/server': ver,
        '@nulweld/devtools': ver,
      },
      devDependencies,
    };
  }
  return { dependencies: {}, devDependencies };
}

/**
 * Sanitizes an arbitrary project name into a safe npm package name
 * (`pkg-name` or `@scope/pkg-name`). Throws if `strict` is true and empty.
 */
export function sanitizePackageName(rawName, { fallback = 'nulweld-app', strict = false } = {}) {
  const input = typeof rawName === 'string' ? rawName.trim() : '';
  if (!input) {
    if (strict) {
      throw new Error('Invalid --name value: package name cannot be empty.');
    }
    return fallback;
  }

  const cleanSegment = (seg) =>
    seg
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, '-')
      .replace(/\.{2,}/g, '-')
      .replace(/^[-._]+|[-._]+$/g, '');

  if (input.startsWith('@') && input.includes('/')) {
    const slashIdx = input.indexOf('/');
    const rawScope = input.slice(1, slashIdx).trim().toLowerCase();
    const rawPkg = input.slice(slashIdx + 1).trim().toLowerCase();
    if (FORBIDDEN_PACKAGE_KEYS.has(rawScope) || FORBIDDEN_PACKAGE_KEYS.has(rawPkg)) {
      if (strict) {
        throw new Error(`Invalid scoped --name value "${rawName}": reserved JavaScript prototype key is not allowed.`);
      }
      return fallback;
    }
    const scope = cleanSegment(input.slice(1, slashIdx));
    const pkg = cleanSegment(input.slice(slashIdx + 1));
    if (scope && pkg && !FORBIDDEN_PACKAGE_KEYS.has(scope) && !FORBIDDEN_PACKAGE_KEYS.has(pkg)) {
      return `@${scope}/${pkg}`;
    }
    if (strict) {
      throw new Error(`Invalid scoped --name value "${rawName}".`);
    }
    return pkg && !FORBIDDEN_PACKAGE_KEYS.has(pkg) ? pkg : fallback;
  }

  if (FORBIDDEN_PACKAGE_KEYS.has(input.toLowerCase())) {
    if (strict) {
      throw new Error(`Invalid --name value "${rawName}": reserved JavaScript prototype key is not allowed.`);
    }
    return fallback;
  }
  const cleaned = cleanSegment(input);
  if (!cleaned || FORBIDDEN_PACKAGE_KEYS.has(cleaned)) {
    if (strict) {
      throw new Error(
        FORBIDDEN_PACKAGE_KEYS.has(cleaned)
          ? `Invalid --name value "${rawName}": reserved JavaScript prototype key is not allowed.`
          : `Invalid --name value "${rawName}": must contain alphanumeric characters.`
      );
    }
    return fallback;
  }
  return cleaned;
}

function deriveWorkspaceScope(pkgName, explicitScope) {
  if (typeof explicitScope === 'string' && explicitScope.trim()) {
    return sanitizeProjectName(explicitScope.replace(/^@/, ''), { fallback: 'workspace' });
  }
  if (pkgName.startsWith('@') && pkgName.includes('/')) {
    return sanitizeProjectName(pkgName.slice(1, pkgName.indexOf('/')), { fallback: 'workspace' });
  }
  return sanitizeProjectName(pkgName, { fallback: 'workspace' });
}

function deriveBaseAppName(pkgName) {
  const raw = pkgName.includes('/') ? pkgName.slice(pkgName.indexOf('/') + 1) : pkgName;
  return sanitizeProjectName(raw, { fallback: 'app' });
}

function buildWorkspaceFiles({ pkgName, scope, preset, renderMode, ai = true, agents = undefined, mcp = true, strictZeroDep = false, npm = false }) {
  const baseApp = deriveBaseAppName(pkgName);
  const files = {};
  const tsconfigPaths = {};
  const createdProjects = [];
  const scripts = {};

  const boundaryRules = [
    { sourceTag: 'type:lib', notDependOnLibsWithTags: ['type:app', 'type:e2e'] },
    { sourceTag: 'runtime:browser', notDependOnLibsWithTags: ['runtime:node'] },
    { sourceTag: 'runtime:isomorphic', onlyDependOnLibsWithTags: ['runtime:isomorphic'] },
  ];

  if (preset === 'frontend') {
    const webName = baseApp;
    Object.assign(files, buildFrontendAppFiles({ appName: webName, scopeTag: webName, port: 4200 }));
    files['libs/.gitkeep'] = '';
    createdProjects.push({ name: webName, projectType: 'application', runtime: 'browser', rootRel: `apps/${webName}` });
    scripts.start = `nulweld dev ${webName}`;
    scripts.dev = `nulweld dev ${webName}`;
    scripts.build = `nulweld build ${webName}`;
  } else if (preset === 'backend') {
    const apiName = baseApp;
    Object.assign(
      files,
      buildBackendAppFiles({ apiName, scopeTag: apiName, port: 3000, renderMode: 'api-only' })
    );
    files['libs/.gitkeep'] = '';
    createdProjects.push({ name: apiName, projectType: 'application', runtime: 'node', rootRel: `apps/${apiName}` });
    scripts.start = `nulweld dev ${apiName}`;
    scripts.dev = `nulweld dev ${apiName}`;
    scripts.build = `nulweld build ${apiName}`;
    scripts['start:prod'] = `node dist/apps/${apiName}/main.js`;
  } else if (preset === 'fullstack') {
    const webName = `${baseApp}-web`;
    const apiName = `${baseApp}-api`;
    const sharedName = `${baseApp}-shared`;
    const sharedImportPath = `@${scope}/${sharedName}`;
    const scopeTag = baseApp;

    Object.assign(
      files,
      buildSharedTasksLibFiles({ libName: sharedName, importPath: sharedImportPath, scopeTag }),
      buildFullstackWebAppFiles({
        webName,
        apiName,
        sharedImportPath,
        scopeTag,
        port: 4200,
        apiPort: 3000,
        renderMode,
      }),
      buildBackendAppFiles({
        apiName,
        scopeTag,
        port: 3000,
        renderMode,
        clientProjectName: webName,
        sharedImportPath,
      })
    );
    tsconfigPaths[sharedImportPath] = [`./libs/${sharedName}/index.ts`];
    tsconfigPaths[`${sharedImportPath}/*`] = [`./libs/${sharedName}/*`];

    createdProjects.push(
      { name: sharedName, projectType: 'library', runtime: 'isomorphic', rootRel: `libs/${sharedName}`, importPath: sharedImportPath },
      { name: webName, projectType: 'application', runtime: 'browser', rootRel: `apps/${webName}` },
      { name: apiName, projectType: 'application', runtime: 'node', rootRel: `apps/${apiName}` }
    );

    scripts.start = `nulweld dev ${webName}`;
    scripts.dev = `nulweld dev ${webName}`;
    scripts.server = `nulweld dev ${apiName}`;
    scripts.build = renderMode === 'api-only' ? 'nulweld run-many -t build' : `nulweld build ${apiName}`;
    scripts['start:prod'] =
      renderMode === 'api-only'
        ? `node dist/apps/${apiName}/main.js`
        : `node dist/apps/${apiName}/server/main.js`;
  } else {
    // `empty` workspace
    files['apps/.gitkeep'] = '';
    files['libs/.gitkeep'] = '';
    scripts.build = 'nulweld run-many -t build';
  }

  scripts.test = 'nulweld run-many -t test';
  scripts.lint = 'nulweld run-many -t lint';
  scripts.audit = npm ? 'nulweld audit . --allow-nulweld-npm' : 'nulweld audit .';
  scripts.graph = 'nulweld graph';
  scripts.affected = 'nulweld affected -t test';

  const manifestDeps = npm ? buildPresetNpmManifestDeps(preset) : { dependencies: {}, devDependencies: {} };
  const packageJson = {
    name: pkgName,
    version: '0.1.0',
    private: true,
    type: 'module',
    engines: {
      node: '>=24.0.0',
    },
    scripts,
    dependencies: manifestDeps.dependencies,
    devDependencies: manifestDeps.devDependencies,
  };

  const nulweldJson = {
    name: pkgName,
    version: '0.1.0',
    imports: { ...BASE_BROWSER_IMPORTS },
    workspace: {
      version: 1,
      scope,
      layout: {
        appsDir: 'apps',
        libsDir: 'libs',
        packagesDir: 'packages',
        distDir: 'dist',
      },
      cache: {
        enabled: true,
        dir: '.nulweld/cache',
        cacheableTargets: ['build', 'test', 'lint', 'audit'],
      },
      affected: {
        defaultBase: 'main',
      },
      targetDefaults: {
        build: { dependsOn: ['^build'], cache: true },
        test: { cache: true },
        lint: { cache: true },
        audit: { cache: true },
      },
      boundaries: {
        enforce: true,
        rules: boundaryRules,
      },
    },
  };

  const tsconfigJson = {
    compilerOptions: {
      target: 'ES2023',
      module: 'ESNext',
      moduleResolution: 'bundler',
      jsx: 'react-jsx',
      jsxImportSource: '@nulweld/web',
      experimentalDecorators: true,
      emitDecoratorMetadata: true,
      allowImportingTsExtensions: true,
      noEmit: true,
      strict: true,
      skipLibCheck: true,
      baseUrl: '.',
      paths: tsconfigPaths,
    },
    include: ['apps/**/*', 'libs/**/*'],
  };

  const gitignore = `${npm ? 'node_modules/\n' : ''}dist/
.nulweld/
coverage/
*.db
*.sqlite
*.log
.DS_Store
`;

  const projectsListMd =
    createdProjects.length > 0
      ? createdProjects
          .map(
            (p) =>
              `- \`${p.name}\` (\`${p.projectType}\`, \`${p.runtime}\`) — \`${p.rootRel}\`${p.importPath ? ` (\`${p.importPath}\`)` : ''}`
          )
          .join('\n')
      : '- Empty workspace — generate your first project with `npx nulweld g app web --type fullstack`';

  const readmeMd = `# ${pkgName}

Zero-dependency Nulweld Workspace (\`apps/\` + \`libs/\`, native \`.tsx\` & \`.scss\`, project graph, local task cache, git \`affected\`, and enforced module boundaries).

## Workspace Projects

${projectsListMd}

## Commands

\`\`\`bash
# Run dev server
npm start

# Generate additional apps or shared libraries
npx nulweld g app admin --type frontend
npx nulweld g lib shared-utils --runtime isomorphic

# Run targets across all or git-affected projects (with .nulweld/cache)
npx nulweld run-many -t test
npx nulweld affected -t build
npx nulweld graph
npx nulweld audit .
\`\`\`
`;

  files['package.json'] = JSON.stringify(packageJson, null, 2) + '\n';
  files['nulweld.json'] = JSON.stringify(nulweldJson, null, 2) + '\n';
  files['tsconfig.json'] = JSON.stringify(tsconfigJson, null, 2) + '\n';
  files['.gitignore'] = gitignore;
  files['README.md'] = readmeMd;

  if (ai) {
    Object.assign(
      files,
      buildConsumerAiFiles({
        pkgName,
        scope,
        preset,
        renderMode,
        projects: createdProjects,
        agents,
        includeMcp: Boolean(mcp),
        strictZeroDep: Boolean(strictZeroDep),
      }),
    );
  }

  return { files, createdProjects };
}

/**
 * Interactive zero-dependency CLI wizard (`node:readline`) letting users initialize a Nulweld
 * workspace with their chosen starting preset (`fullstack`, `frontend`, `backend`, or `empty`).
 */
export async function promptInitOptions({
  dir = undefined,
  template = undefined,
  preset = undefined,
  render = undefined,
  name = undefined,
  scope = undefined,
  force = false,
  input = process.stdin,
  output = process.stdout,
} = {}) {
  const rl = readline.createInterface({
    input,
    output,
    terminal: Boolean(input && input.isTTY && output && output.isTTY),
  });

  const queuedLines = [];
  const waiters = [];
  let closed = false;
  let aborted = false;

  const createAbortError = () => new Error('Project initialization cancelled.');

  rl.on('SIGINT', () => {
    aborted = true;
    closed = true;
    while (waiters.length > 0) {
      const { reject } = waiters.shift();
      reject(createAbortError());
    }
    rl.close();
  });
  rl.on('line', (line) => {
    if (waiters.length > 0) {
      const { resolve } = waiters.shift();
      resolve(line);
    } else {
      queuedLines.push(line);
    }
  });
  rl.on('close', () => {
    closed = true;
    while (waiters.length > 0) {
      const { reject } = waiters.shift();
      reject(createAbortError());
    }
  });

  const ask = (promptText) => {
    if (aborted) return Promise.reject(createAbortError());
    output.write(promptText);
    if (queuedLines.length > 0) return Promise.resolve(queuedLines.shift());
    if (closed) return Promise.reject(createAbortError());
    return new Promise((resolve, reject) => {
      waiters.push({ resolve, reject });
    });
  };

  const c = createStyler(supportsColor({ stream: output }));
  try {
    output.write(`\n${formatRailStart(`NULWELD v${getNulweldVersion()}`, 'Interactive Workspace Setup (Zero-Dependency)', { stream: output })}\n`);
    output.write(`${formatRailLine('', { stream: output })}\n`);

    let resolvedDir = typeof dir === 'string' && dir.trim() ? dir.trim() : '';
    if (!resolvedDir) {
      output.write(`${formatRailStep('Workspace directory', '', { stream: output, done: false })}\n`);
      const answer = (await ask(`${formatRailLine(`${c.dim('default: my-nulweld-workspace')} ${c.cyan(GLYPHS.arrow)} `, { stream: output })}`)).trim();
      resolvedDir = answer || 'my-nulweld-workspace';
    }

    const defaultPkgName = sanitizePackageName(path.basename(resolvedDir), { fallback: 'nulweld-workspace' });
    let resolvedName = name;
    if (resolvedName === undefined || resolvedName === null) {
      output.write(`${formatRailLine('', { stream: output })}\n`);
      output.write(`${formatRailStep('Workspace name', '', { stream: output, done: false })}\n`);
      const answer = (await ask(`${formatRailLine(`${c.dim(`default: ${defaultPkgName}`)} ${c.cyan(GLYPHS.arrow)} `, { stream: output })}`)).trim();
      resolvedName = answer || defaultPkgName;
    }

    const initialTemplate = preset !== undefined ? preset : template;
    let resolvedTemplate = typeof initialTemplate === 'string' && initialTemplate.trim()
      ? initialTemplate.trim().toLowerCase()
      : '';
    if (!resolvedTemplate) {
      output.write(`${formatRailLine('', { stream: output })}\n`);
      output.write(`${formatRailStep('Select initial workspace preset', '', { stream: output, done: false })}\n`);
      output.write(`${formatRailLine(`  ${c.cyan('1)')} ${c.bold('fullstack')}  ${c.dim('— Web app (:4200) + Node 24 API (:3000) + shared isomorphic lib (Recommended)')}`, { stream: output })}\n`);
      output.write(`${formatRailLine(`  ${c.cyan('2)')} ${c.bold('frontend')}   ${c.dim('— Frontend-only workspace (apps/<name> + libs/)')}`, { stream: output })}\n`);
      output.write(`${formatRailLine(`  ${c.cyan('3)')} ${c.bold('backend')}    ${c.dim('— Backend API-only workspace (apps/<name> + libs/)')}`, { stream: output })}\n`);
      output.write(`${formatRailLine(`  ${c.cyan('4)')} ${c.bold('empty')}      ${c.dim('— Empty workspace (apps/ + libs/, add projects via `nulweld g`)')}`, { stream: output })}\n`);
      const answer = (await ask(`${formatRailLine(`${c.dim('Preset [1]')} ${c.cyan(GLYPHS.arrow)} `, { stream: output })}`)).trim().toLowerCase();
      if (answer === '' || answer === '1' || answer === 'fullstack' || answer === 'fs' || answer === 'both') {
        resolvedTemplate = 'fullstack';
      } else if (answer === '2' || answer === 'frontend' || answer === 'fe') {
        resolvedTemplate = 'frontend';
      } else if (answer === '3' || answer === 'backend' || answer === 'be' || answer === 'api') {
        resolvedTemplate = 'backend';
      } else if (answer === '4' || answer === 'empty') {
        resolvedTemplate = 'empty';
      } else {
        resolvedTemplate = answer;
      }
    }

    let resolvedRender = typeof render === 'string' && render.trim() ? render.trim().toLowerCase() : '';
    if (resolvedTemplate === 'fullstack' && !resolvedRender) {
      output.write(`${formatRailLine('', { stream: output })}\n`);
      output.write(`${formatRailStep('Select backend hosting & rendering mode', '', { stream: output, done: false })}\n`);
      output.write(`${formatRailLine(`  ${c.cyan('1)')} ${c.bold('ssr')}        ${c.dim('— Backend serves assets & server-renders .tsx HTML + hydration')}`, { stream: output })}\n`);
      output.write(`${formatRailLine(`  ${c.cyan('2)')} ${c.bold('spa')}        ${c.dim('— Backend serves compiled hashed SPA on a single production port')}`, { stream: output })}\n`);
      output.write(`${formatRailLine(`  ${c.cyan('3)')} ${c.bold('api-only')}   ${c.dim('— Decoupled backend API + separate static frontend build')}`, { stream: output })}\n`);
      const answer = (await ask(`${formatRailLine(`${c.dim('Rendering mode [1]')} ${c.cyan(GLYPHS.arrow)} `, { stream: output })}`)).trim().toLowerCase();
      if (answer === '' || answer === '1' || answer === 'ssr') {
        resolvedRender = 'ssr';
      } else if (answer === '2' || answer === 'spa') {
        resolvedRender = 'spa';
      } else if (answer === '3' || answer === 'api-only' || answer === 'api') {
        resolvedRender = 'api-only';
      } else {
        resolvedRender = answer;
      }
    } else if (resolvedTemplate !== 'fullstack') {
      resolvedRender = resolvedTemplate === 'backend' ? 'api-only' : 'spa';
    }

    output.write(`${formatRailLine('', { stream: output })}\n`);
    output.write(`${formatRailEnd(`Configured "${resolvedName}" (${resolvedTemplate}${resolvedTemplate === 'fullstack' ? `, ${resolvedRender}` : ''})`, { stream: output })}\n\n`);
    return {
      dir: resolvedDir,
      template: resolvedTemplate,
      preset: resolvedTemplate,
      render: resolvedRender || 'spa',
      name: resolvedName,
      scope,
      force,
    };
  } finally {
    rl.close();
  }
}

/**
 * Scaffolds a new zero-dependency Nulweld Workspace (`fullstack`, `frontend`, `backend`, or `empty`).
 */
export async function initProject({
  dir,
  template = undefined,
  preset = undefined,
  render = 'spa',
  name = undefined,
  scope = undefined,
  ai = true,
  agents = undefined,
  mcp = true,
  strictZeroDep = false,
  npm = undefined,
  force = false,
  silent = false,
} = {}) {
  if (typeof dir !== 'string' || !dir.trim()) {
    throw new Error(
      'Missing target directory. Usage: nulweld init <dir> [--preset fullstack|frontend|backend|empty] [--render ssr|spa|api-only] [--name <pkg>] [--scope <scope>] [--force]'
    );
  }
  if (dir.includes('\0')) {
    throw new Error('Invalid target directory: null bytes are not allowed.');
  }

  const rawTemplate = preset !== undefined ? preset : template !== undefined ? template : 'fullstack';
  const normalizedTemplate = typeof rawTemplate === 'string' ? rawTemplate.trim().toLowerCase() : '';
  if (!VALID_INIT_TEMPLATES.includes(normalizedTemplate)) {
    throw new Error(
      `Unknown template "${rawTemplate}". Supported templates: ${VALID_INIT_TEMPLATES.join(', ')}.`
    );
  }

  const normalizedRender =
    typeof render === 'string' && render.trim()
      ? render.trim().toLowerCase()
      : normalizedTemplate === 'backend'
        ? 'api-only'
        : 'spa';
  if (!VALID_RENDER_MODES.includes(normalizedRender)) {
    throw new Error(
      `Unknown render mode "${render}". Supported render modes: ${VALID_RENDER_MODES.join(', ')}.`
    );
  }
  if (normalizedTemplate === 'frontend' && normalizedRender !== 'spa') {
    throw new Error(
      `Render mode "${normalizedRender}" is only supported with "--preset fullstack". Pass "--preset fullstack --render ${normalizedRender}" or omit "--render" for frontend workspaces.`
    );
  }
  if ((normalizedTemplate === 'backend' || normalizedTemplate === 'empty') && normalizedRender === 'ssr') {
    throw new Error(
      `Render mode "ssr" requires a full-stack workspace ("--preset fullstack --render ssr").`
    );
  }

  const targetDir = path.resolve(process.cwd(), dir);
  let targetLstat = null;
  try {
    targetLstat = fs.lstatSync(targetDir);
  } catch {}
  if (targetLstat) {
    if (targetLstat.isSymbolicLink()) {
      throw new Error(`Refusing to initialize into symlinked directory "${targetDir}".`);
    }
    if (!targetLstat.isDirectory()) {
      throw new Error(`Target path "${targetDir}" already exists and is not a directory.`);
    }
    const existing = fs.readdirSync(targetDir);
    if (existing.length > 0 && !force) {
      throw new Error(
        `Target directory "${targetDir}" already exists and is not empty. Pass --force to overwrite.`
      );
    }
  }

  const pkgName =
    name !== undefined && name !== null
      ? sanitizePackageName(String(name), { strict: true })
      : sanitizePackageName(path.basename(targetDir), { fallback: 'nulweld-workspace' });
  const resolvedScope = deriveWorkspaceScope(pkgName, scope);

  const useNpm = npm !== undefined ? Boolean(npm) : IS_INSTALLED_VIA_NPM && !strictZeroDep;

  const { files: fileMap, createdProjects } = buildWorkspaceFiles({
    pkgName,
    scope: resolvedScope,
    preset: normalizedTemplate,
    renderMode: normalizedRender,
    ai,
    agents,
    mcp,
    strictZeroDep,
    npm: useNpm,
  });

  const assertSafeScaffoldTarget = (relPosix) => {
    const segments = relPosix.split('/').filter(Boolean);
    if (segments.length === 0 || segments.some((s) => s === '.' || s === '..' || s.includes('\\') || s.includes('\0'))) {
      throw new Error(`Refusing unsafe scaffold destination path "${relPosix}".`);
    }
    const diskPath = path.join(targetDir, ...segments);
    // Walk every existing segment below targetDir and refuse symlinks even under --force
    let cur = targetDir;
    for (const seg of segments) {
      cur = path.join(cur, seg);
      let st = null;
      try {
        st = fs.lstatSync(cur);
      } catch {}
      if (st && st.isSymbolicLink()) {
        throw new Error(`Refusing to write scaffold file through symlinked path "${relPosix}".`);
      }
    }
    if (!validateSafeDiskPath(targetDir, diskPath)) {
      throw new Error(`Refusing scaffold destination path escaping target directory: "${relPosix}".`);
    }
    return diskPath;
  };

  // Pre-validate every scaffold path before writing so symlink traps leave the filesystem untouched
  const plannedWrites = [];
  for (const [relPosix, content] of Object.entries(fileMap)) {
    const diskPath = assertSafeScaffoldTarget(relPosix);
    plannedWrites.push({ relPosix, content, diskPath });
  }

  fs.mkdirSync(targetDir, { recursive: true });

  const writtenFiles = [];
  for (const { relPosix, content } of plannedWrites) {
    const diskPath = assertSafeScaffoldTarget(relPosix);
    fs.mkdirSync(path.dirname(diskPath), { recursive: true });
    // Re-check destination immediately before writing
    if (!validateSafeDiskPath(targetDir, diskPath)) {
      throw new Error(`Refusing scaffold destination path escaping target directory: "${relPosix}".`);
    }
    fs.writeFileSync(diskPath, content, 'utf8');
    writtenFiles.push(relPosix);
  }
  writtenFiles.sort();

  if (!silent) {
    const c = createStyler();
    const modeLabel =
      normalizedTemplate === 'fullstack' ? `${normalizedTemplate}, ${normalizedRender}` : normalizedTemplate;
    const cardLines = [
      '',
      `  ${c.green(GLYPHS.ok)} ${c.bold(`Scaffolded Nulweld Workspace (${modeLabel}) "${pkgName}"`)}`,
      '',
      `  ${c.dim('Directory'.padEnd(11))} ${c.white(targetDir)}`,
      `  ${c.dim('Scope'.padEnd(11))} ${c.cyan(`@${resolvedScope}/*`)}`,
    ];
    if (createdProjects.length > 0) {
      cardLines.push(`  ${c.dim('Projects'.padEnd(11))} ${createdProjects.map((p) => c.white(p.name)).join(c.dim(', '))}`);
    }
    cardLines.push(
      `  ${c.dim('Files'.padEnd(11))} ${c.green(String(writtenFiles.length))} ${c.dim(useNpm ? '(first-party @nulweld/* deps only)' : '(0 external dependencies)')}`,
      '',
      `  ${c.dim('Next steps')}`,
      `   ${c.cyan(GLYPHS.arrow)} ${c.white(`cd ${dir}`)}`,
      ...(useNpm ? [`   ${c.cyan(GLYPHS.arrow)} ${c.white('npm install')}`] : []),
      `   ${c.cyan(GLYPHS.arrow)} ${c.white(normalizedTemplate === 'empty' ? 'npx nulweld g app web --type fullstack' : 'npm start')}`,
      '',
    );
    console.log('\n' + formatCard({ title: `NULWELD v${getNulweldVersion()}`, subtitle: 'init', lines: cardLines }) + '\n');
  }

  return {
    dir: targetDir,
    name: pkgName,
    scope: resolvedScope,
    template: normalizedTemplate,
    preset: normalizedTemplate,
    render: normalizedTemplate === 'fullstack' ? normalizedRender : normalizedTemplate === 'backend' ? 'api-only' : 'spa',
    projects: createdProjects,
    files: writtenFiles,
  };
}
