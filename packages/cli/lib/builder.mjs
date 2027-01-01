/**
 * Production static frontend builder (`build`) and ahead-of-time backend
 * decorator/TypeScript compiler (`compileServerProject`) for `@nulweld/cli`.
 * Zero external dependencies.
 */

import fs from 'node:fs';
import path from 'node:path';
import { stripTypeScriptTypes } from 'node:module';
import { gzipSync } from 'node:zlib';
import { pathToFileURL } from 'node:url';
import { CLI_PACKAGES_DIR, KNOWN_FILE_EXTENSIONS } from './constants.mjs';
import {
  assertSafeOutDir,
  filterShadowedPackageImports,
  findWorkspaceRoot,
  formatBytes,
  isExcludedBuildFile,
  isPathInside,
  isScssPartialPath,
  loadConsumerNpm,
  readNulweldConfig,
  resolveOfficialPackageAsset,
  resolveOptionalDecoratorCompilerPath,
  resolveSafePath,
  resolveWorkspacePackageFile,
  sha256Hex,
  toPosix,
  walkFiles,
} from './utils.mjs';
import {
  applyTextReplacements,
  extractAssetStringTokens,
  extractImportSpecifiers,
  rewriteImportSpecifiers,
} from './lexer.mjs';
import {
  escapeHtmlAttr,
  injectBeforeHeadClose,
  injectIntoHead,
  parseHtmlTagAttrs,
  scanHtmlTags,
  serializeJsonForScript,
} from './html.mjs';
import {
  compileTsx,
  compileTs,
  collectTopLevelBindings,
  preloadDecoratorCompiler,
} from '../tsx-compiler.mjs';
import { compileScss } from '../scss-compiler.mjs';
import { resolveNpmRequest } from '../npm-resolver.mjs';
import { minifyCss, minifyJs } from './minify.mjs';
import {
  buildScssCompileOptions,
  hasWorkspaceConfig,
  isBrowserAccessibleLibFile,
  loadWorkspace,
  resolveWorkspaceLibSpecifier,
  sameDiskPath,
} from './workspace.mjs';
import {
  GLYPHS,
  createStyler,
  formatCard,
  formatCodeFrame,
  formatTable,
  getNulweldVersion,
} from './terminal.mjs';

function resolveWebReference(fromWebPath, ref, { allowBareRelative = false } = {}) {
  if (!ref || /^(https?:|data:|mailto:|tel:|blob:|javascript:|vbscript:|\/\/|#)/i.test(ref)) return null;
  const cleanRef = ref.split(/[?#]/, 1)[0].trim();
  if (!cleanRef) return null;
  if (cleanRef.startsWith('/')) {
    return path.posix.normalize(cleanRef);
  }
  if (cleanRef.startsWith('./') || cleanRef.startsWith('../')) {
    const dir = path.posix.dirname(fromWebPath);
    return path.posix.normalize(path.posix.join(dir, cleanRef));
  }
  if (allowBareRelative && !/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(cleanRef)) {
    const dir = path.posix.dirname(fromWebPath);
    return path.posix.normalize(path.posix.join(dir, cleanRef));
  }
  return null;
}

function isExternalImportMapUrl(target) {
  if (typeof target !== 'string') return false;
  const normalized = target.replace(/^[\u0000-\u0020]+|[\u0000-\u0020]+$/g, '').replace(/[\t\r\n]+/g, '');
  return /^(?:\/\/|[a-zA-Z][a-zA-Z0-9+.-]*:)/.test(normalized);
}

/**
 * Tokenize CSS comments (`/* ... *\/`) and quoted strings so `@import` and `url(...)`
 * rewriting skips comments and property string literals (e.g. `content: "url(...)"`).
 */
function rewriteCssUrls(cssSource, mapUrl) {
  const len = cssSource.length;
  let out = '';
  let i = 0;

  const isIdentChar = (c) => /[a-zA-Z0-9_-]/.test(c);

  const skipCssWsAndComments = (pos) => {
    let p = pos;
    let skipped = '';
    while (p < len) {
      const c = cssSource[p];
      if (c === ' ' || c === '\t' || c === '\n' || c === '\r' || c === '\f') {
        skipped += c;
        p++;
        continue;
      }
      if (c === '/' && cssSource[p + 1] === '*') {
        const end = cssSource.indexOf('*/', p + 2);
        const sliceEnd = end === -1 ? len : end + 2;
        skipped += cssSource.slice(p, sliceEnd);
        p = sliceEnd;
        continue;
      }
      break;
    }
    return { nextPos: p, skipped };
  };

  const scanQuotedString = (pos) => {
    const quote = cssSource[pos];
    let p = pos + 1;
    while (p < len) {
      const c = cssSource[p];
      if (c === '\\' && p + 1 < len) {
        p += cssSource[p + 1] === '\r' && cssSource[p + 2] === '\n' ? 3 : 2;
        continue;
      }
      if (c === quote) {
        return { quote, inner: cssSource.slice(pos + 1, p), nextPos: p + 1 };
      }
      p++;
    }
    return { quote, inner: cssSource.slice(pos + 1, len), nextPos: len, unterminated: true };
  };

  const scanUrlCall = (pos) => {
    const prefixStart = pos;
    let p = pos + 4; // after `url(`
    while (p < len && /[ \t\n\r\f]/.test(cssSource[p])) p++;
    const beforeRef = cssSource.slice(prefixStart, p);
    if (p < len && (cssSource[p] === '"' || cssSource[p] === "'")) {
      const str = scanQuotedString(p);
      if (str.unterminated) {
        return { text: cssSource.slice(prefixStart, str.nextPos), nextPos: str.nextPos };
      }
      let endP = str.nextPos;
      while (endP < len && /[ \t\n\r\f]/.test(cssSource[endP])) endP++;
      if (endP < len && cssSource[endP] === ')') {
        const mapped = mapUrl(str.inner);
        return {
          text: `${beforeRef}${str.quote}${mapped}${str.quote}${cssSource.slice(str.nextPos, endP + 1)}`,
          nextPos: endP + 1,
        };
      }
      return { text: cssSource.slice(prefixStart, endP), nextPos: endP };
    }
    const rawStart = p;
    let parenDepth = 1;
    let inXmlTag = false;
    while (p < len) {
      const c = cssSource[p];
      if (c === '\\' && p + 1 < len) {
        p += 2;
        continue;
      }
      if (c === '<') {
        inXmlTag = true;
        p++;
        continue;
      }
      if (c === '>') {
        inXmlTag = false;
        p++;
        continue;
      }
      if (inXmlTag && (c === '"' || c === "'")) {
        let k = p - 1;
        while (k >= 0 && (cssSource[k] === ' ' || cssSource[k] === '\t')) k--;
        if (k >= 0 && cssSource[k] === '=') {
          let q = p + 1;
          let closed = false;
          while (q < len) {
            const qc = cssSource[q];
            if (qc === '\\' && q + 1 < len) {
              q += 2;
              continue;
            }
            if (qc === '\n' || qc === '\r' || qc === '<' || qc === '>' || qc === '}') break;
            if (qc === c) {
              q++;
              closed = true;
              break;
            }
            q++;
          }
          if (closed) {
            p = q;
            continue;
          }
        }
      }
      if (c === '(') {
        parenDepth++;
        p++;
        continue;
      }
      if (c === ')') {
        parenDepth--;
        if (parenDepth === 0) {
          const raw = cssSource.slice(rawStart, p);
          const trimmed = raw.trimEnd();
          const trailingWs = raw.slice(trimmed.length);
          const mapped = trimmed ? mapUrl(trimmed) : trimmed;
          return { text: `${beforeRef}${mapped}${trailingWs})`, nextPos: p + 1 };
        }
      }
      p++;
    }
    return { text: cssSource.slice(prefixStart, len), nextPos: len };
  };

  while (i < len) {
    const ch = cssSource[i];

    // CSS comment `/* ... */` — copy verbatim
    if (ch === '/' && cssSource[i + 1] === '*') {
      const end = cssSource.indexOf('*/', i + 2);
      const sliceEnd = end === -1 ? len : end + 2;
      out += cssSource.slice(i, sliceEnd);
      i = sliceEnd;
      continue;
    }

    // CSS quoted string (e.g. `content: "url(...)"`) — copy verbatim
    if (ch === '"' || ch === "'") {
      const str = scanQuotedString(i);
      out += cssSource.slice(i, str.nextPos);
      i = str.nextPos;
      continue;
    }

    // `@import "..."` / `@import url(...)`
    if (
      ch === '@' &&
      cssSource.slice(i, i + 7).toLowerCase() === '@import' &&
      (i + 7 >= len || !isIdentChar(cssSource[i + 7]))
    ) {
      const head = cssSource.slice(i, i + 7);
      const { nextPos, skipped } = skipCssWsAndComments(i + 7);
      if (nextPos < len && (cssSource[nextPos] === '"' || cssSource[nextPos] === "'")) {
        const str = scanQuotedString(nextPos);
        if (!str.unterminated) {
          out += `${head}${skipped}${str.quote}${mapUrl(str.inner)}${str.quote}`;
          i = str.nextPos;
          continue;
        }
      } else if (
        nextPos + 4 <= len &&
        cssSource.slice(nextPos, nextPos + 4).toLowerCase() === 'url('
      ) {
        const u = scanUrlCall(nextPos);
        out += `${head}${skipped}${u.text}`;
        i = u.nextPos;
        continue;
      }
      out += head;
      i += 7;
      continue;
    }

    // Standalone `url(...)`
    if (
      (ch === 'u' || ch === 'U') &&
      cssSource.slice(i, i + 4).toLowerCase() === 'url(' &&
      (i === 0 || !isIdentChar(cssSource[i - 1]))
    ) {
      const u = scanUrlCall(i);
      out += u.text;
      i = u.nextPos;
      continue;
    }

    out += ch;
    i++;
  }

  return out;
}

function extractCssReferences(cssSource) {
  const refs = [];
  rewriteCssUrls(cssSource, (ref) => {
    refs.push(ref);
    return ref;
  });
  return refs;
}

function extractHtmlReferences(htmlSource) {
  const refs = [];
  for (const tag of scanHtmlTags(htmlSource)) {
    if (tag.isClose) continue;
    if (tag.name !== 'script' && tag.name !== 'link' && tag.name !== 'img' && tag.name !== 'source') {
      continue;
    }
    const attrs = parseHtmlTagAttrs(tag.rawAttrs);
    if (attrs.src) refs.push({ ref: attrs.src, isModuleImport: tag.name === 'script' });
    if (attrs.href) refs.push({ ref: attrs.href, isModuleImport: false });
  }
  return refs;
}

function normalizeOutputWebPath(webPath) {
  if (webPath.endsWith('.tsx')) return webPath.slice(0, -4) + '.js';
  if (webPath.endsWith('.jsx')) return webPath.slice(0, -4) + '.js';
  if (webPath.endsWith('.mts')) return webPath.slice(0, -4) + '.js';
  if (webPath.endsWith('.ts')) return webPath.slice(0, -3) + '.js';
  if (webPath.endsWith('.scss')) return webPath.slice(0, -5) + '.css';
  return webPath;
}

function computeModuleImportPath(fromFile, absTarget) {
  const fromDir = path.dirname(path.resolve(fromFile));
  const resolvedTarget = path.resolve(absTarget);
  const rel = path.relative(fromDir, resolvedTarget);
  // Across Windows drives `path.relative` returns an absolute path; fall back to file:// URL
  if (path.isAbsolute(rel)) {
    return pathToFileURL(resolvedTarget).href;
  }
  const posixRel = toPosix(rel);
  return posixRel.startsWith('.') ? posixRel : './' + posixRel;
}

function appendServerDecoratorImports(code, names, importSource) {
  if (names.length === 0) return code;
  const importLine = `import { ${names.join(', ')} } from ${JSON.stringify(importSource)};\n`;
  const sourceUrlIdx = code.lastIndexOf('\n//# sourceURL=');
  if (sourceUrlIdx !== -1) {
    const before = code.slice(0, sourceUrlIdx);
    const after = code.slice(sourceUrlIdx);
    const sep = before.endsWith('\n') ? '' : '\n';
    return `${before}${sep}${importLine}${after}`;
  }
  const sep = code.endsWith('\n') ? '' : '\n';
  return `${code}${sep}${importLine}`;
}

/**
 * Build output must not embed the build machine's absolute paths: they disclose the local user
 * name and directory layout, and they make content hashes differ between machines. Rewrite the
 * trailing `//# sourceURL=<absolute file>` comment to a workspace-relative POSIX path.
 * @param {string} code
 * @param {string} diskPath
 * @param {string} rootDir
 */
function relativizeSourceUrl(code, diskPath, rootDir) {
  const marker = `//# sourceURL=${diskPath}`;
  if (!code.includes(marker)) return code;
  const rel = toPosix(path.relative(rootDir, diskPath));
  const safeRel = rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel : path.basename(diskPath);
  return code.split(marker).join(`//# sourceURL=${safeRel}`);
}

function stripTsWithTransformFallback(code, filename) {
  try {
    return stripTypeScriptTypes(code, { mode: 'strip', sourceUrl: filename });
  } catch (err) {
    if (err && err.code === 'ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX') {
      return stripTypeScriptTypes(code, { mode: 'transform', sourceUrl: filename });
    }
    throw err;
  }
}

/**
 * Resolve a bare `@nulweld/*` specifier to an absolute file inside `packagesDir` (if present).
 * @param {string} spec
 * @param {string | null} packagesDir
 * @returns {string | null}
 */
function resolveLocalNulweldPackageEntry(spec, packagesDir) {
  if (!packagesDir || typeof spec !== 'string' || !spec.startsWith('@nulweld/')) return null;
  if (spec.includes('\0') || spec.includes('\\')) return null;
  if (!fs.existsSync(packagesDir) || !fs.statSync(packagesDir).isDirectory()) return null;
  for (const entry of fs.readdirSync(packagesDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const pkgDir = path.join(packagesDir, entry.name);
    const pkgPath = path.join(pkgDir, 'package.json');
    if (!fs.existsSync(pkgPath)) continue;
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
      if (pkg?.name !== spec && !spec.startsWith(`${pkg?.name}/`)) continue;
      const sub = spec === pkg.name ? '.' : `./${spec.slice(pkg.name.length + 1)}`;
      const exportsField = pkg.exports;
      if (exportsField && typeof exportsField === 'object' && !Array.isArray(exportsField)) {
        const resolveTarget = (val) =>
          typeof val === 'string'
            ? val
            : (val && typeof val === 'object' ? (val.default || val.import) : null);

        const rawDirect = resolveTarget(exportsField[sub]);
        if (typeof rawDirect === 'string') {
          const candidate = path.resolve(pkgDir, rawDirect);
          if (isPathInside(pkgDir, candidate) && fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
            return candidate;
          }
        }

        // Wildcard subpath exports (e.g. `"./*": "./*"` or `"./lib/*": "./lib/*"`)
        for (const [pattern, targetSpec] of Object.entries(exportsField)) {
          const starIdx = pattern.indexOf('*');
          if (starIdx === -1) continue;
          const prefix = pattern.slice(0, starIdx);
          const suffix = pattern.slice(starIdx + 1);
          if (!sub.startsWith(prefix) || !sub.endsWith(suffix) || sub.length < prefix.length + suffix.length) {
            continue;
          }
          const matched = sub.slice(prefix.length, suffix.length ? sub.length - suffix.length : undefined);
          if (!matched || matched.includes('..') || matched.includes('\\') || matched.includes('\0')) {
            continue;
          }
          const rawTarget = resolveTarget(targetSpec);
          if (typeof rawTarget !== 'string') continue;
          const substituted = rawTarget.includes('*') ? rawTarget.replace('*', matched) : rawTarget;
          const candidate = path.resolve(pkgDir, substituted);
          if (isPathInside(pkgDir, candidate) && fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
            return candidate;
          }
        }
      } else if (sub === '.' && typeof pkg.main === 'string') {
        const candidate = path.resolve(pkgDir, pkg.main);
        if (isPathInside(pkgDir, candidate) && fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
          return candidate;
        }
      }
    } catch {}
  }
  return null;
}

/**
 * Compiles a `@nulweld/server` directory ahead-of-time into `<outDir>` (e.g. `dist/server/`):
 * - Lowers TypeScript decorators & constructor parameter properties via `packages/server/decorator-compiler.mjs`
 * - Compiles imported `.tsx`/`.jsx` SSR views via `packages/cli/tsx-compiler.mjs`
 * - Stubs `.scss`/`.css` imports referenced by SSR modules so plain Node 24 runs cleanly
 * - Strips/transforms all TypeScript types via Node built-in `stripTypeScriptTypes` (with `mode: 'transform'` fallback for `enum`/`namespace`)
 * - Bundles any imported local `.ts`/`.mts`/`.tsx`/`.jsx` modules outside `serverRootDir` into `<outDir>/__external/`
 * - Rewrites relative `.ts`/`.mts`/`.tsx`/`.jsx` imports to `.js`/`.mjs` and rebases remaining external imports
 * so production containers run plain `node dist/server/main.js` with zero runtime compile overhead.
 */
export async function compileServerProject({
  entry,
  outDir,
  packagesDir = null,
  workspaceRoot = null,
  onlyCode = false,
  silent = false,
} = {}) {
  if (!entry) throw new Error('compileServerProject() requires an `entry` file path.');
  const entryPath = path.resolve(process.cwd(), entry);
  if (!fs.existsSync(entryPath) || !fs.statSync(entryPath).isFile()) {
    throw new Error(`Server entry file does not exist: ${entryPath}`);
  }

  const serverRootDir = path.dirname(entryPath);
  const serverOutDir = path.resolve(outDir);
  const detectedServerWsRoot = findWorkspaceRoot(serverRootDir);
  const rootDir = workspaceRoot ? path.resolve(workspaceRoot) : detectedServerWsRoot;
  assertSafeOutDir(serverOutDir, [serverRootDir, rootDir, process.cwd()]);

  const effectiveServerWsRoot =
    hasWorkspaceConfig(detectedServerWsRoot) && isPathInside(rootDir, detectedServerWsRoot)
      ? detectedServerWsRoot
      : rootDir;
  let workspace = null;
  try {
    workspace = loadWorkspace(serverRootDir, { rootDir: effectiveServerWsRoot });
  } catch {
    workspace = null;
  }
  assertSafeOutDir(serverOutDir, collectWorkspaceProtectedDirs(workspace, rootDir));

  const resolvedPackagesDir = packagesDir && fs.existsSync(packagesDir)
    ? path.resolve(packagesDir)
    : fs.existsSync(path.join(rootDir, 'packages'))
      ? path.join(rootDir, 'packages')
      : CLI_PACKAGES_DIR;
  const shouldRewriteLocalWorkspaceBareImports =
    isPathInside(rootDir, resolvedPackagesDir) &&
    !fs.existsSync(path.join(rootDir, 'node_modules'));

  const compilerPath = resolveOptionalDecoratorCompilerPath(
    resolvedPackagesDir,
    rootDir,
    serverRootDir,
  );
  const decoratorsRuntimePath = fs.existsSync(path.join(resolvedPackagesDir, 'server', 'decorators.js'))
    ? path.join(resolvedPackagesDir, 'server', 'decorators.js')
    : resolveWorkspacePackageFile(rootDir, 'server', 'decorators.js');
  const webRuntimePath = fs.existsSync(path.join(resolvedPackagesDir, 'core', 'index.js'))
    ? path.join(resolvedPackagesDir, 'core', 'index.js')
    : fs.existsSync(path.join(resolvedPackagesDir, 'web', 'index.js'))
      ? path.join(resolvedPackagesDir, 'web', 'index.js')
      : resolveWorkspacePackageFile(rootDir, 'core', 'index.js');

  const decoratorMod = await preloadDecoratorCompiler({ compilerPath, required: true });
  const { transformDecoratorsDetailed, needsDecoratorTransform } = decoratorMod;

  fs.rmSync(serverOutDir, { recursive: true, force: true });
  fs.mkdirSync(serverOutDir, { recursive: true });

  const serverIgnorePaths = new Set([serverOutDir]);
  if (workspace?.distDir) serverIgnorePaths.add(path.resolve(workspace.distDir));
  const allFiles = walkFiles(
    serverRootDir,
    new Set(['.git', 'node_modules', 'dist', '.verify-dist']),
    serverIgnorePaths
  );
  const emittedFiles = [];
  let totalBytes = 0;

  // Queue-based compilation so imported local `.ts`/`.mts`/`.tsx`/`.jsx` files outside `serverRootDir`
  // (e.g. shared DTOs and SSR views) are also compiled & bundled into `__external/`.
  const queue = [];
  const queuedDiskPaths = new Map(); // normalized absDiskPath -> outFile
  const diskPathKey = (p) => {
    const abs = path.resolve(p);
    return process.platform === 'win32' ? abs.toLowerCase() : abs;
  };

  for (const diskPath of allFiles) {
    if (
      isExcludedBuildFile(serverRootDir, diskPath, {
        excludePackageJson: false,
        excludeScssPartials: false,
        allowWellKnown: false,
      })
    ) {
      continue;
    }
    const relFromServer = toPosix(path.relative(serverRootDir, diskPath));
    const ext = path.extname(diskPath).toLowerCase();
    if (
      onlyCode &&
      !['.ts', '.mts', '.tsx', '.jsx', '.js', '.mjs', '.cjs', '.json'].includes(ext)
    ) {
      continue;
    }
    let outRel = relFromServer;
    if (ext === '.ts') outRel = relFromServer.slice(0, -3) + '.js';
    else if (ext === '.mts') outRel = relFromServer.slice(0, -4) + '.mjs';
    else if (ext === '.tsx' || ext === '.jsx') outRel = relFromServer.slice(0, -4) + '.js';
    const outFile = path.join(serverOutDir, outRel);
    const absDisk = path.resolve(diskPath);
    queuedDiskPaths.set(diskPathKey(absDisk), outFile);
    queue.push({ diskPath: absDisk, outFile, outRel, original: relFromServer });
  }

  function resolveRelativeServerTarget(fromDiskPath, spec) {
    const cleanSpec = typeof spec === 'string' ? spec.split(/[?#]/, 1)[0] : '';
    const isTrailingSlash = cleanSpec.endsWith('/');
    const absRaw = path.resolve(path.dirname(fromDiskPath), cleanSpec);
    const rawLower = absRaw.toLowerCase();
    if (!isTrailingSlash) {
      if (queuedDiskPaths.has(diskPathKey(absRaw))) return absRaw;
      if (fs.existsSync(absRaw) && fs.statSync(absRaw).isFile()) return absRaw;
      if (rawLower.endsWith('.scss') || rawLower.endsWith('.css')) return absRaw;
    }

    const candidates = [];
    if (!isTrailingSlash && rawLower.endsWith('.js')) {
      const stem = absRaw.slice(0, -3);
      candidates.push(stem + '.tsx', stem + '.ts', stem + '.jsx');
    } else if (!isTrailingSlash && rawLower.endsWith('.mjs')) {
      const stem = absRaw.slice(0, -4);
      candidates.push(stem + '.mts', stem + '.ts');
    } else {
      const ext = path.extname(absRaw).toLowerCase();
      if (isTrailingSlash || !KNOWN_FILE_EXTENSIONS.has(ext)) {
        if (!isTrailingSlash) {
          candidates.push(
            absRaw + '.tsx',
            absRaw + '.ts',
            absRaw + '.mts',
            absRaw + '.js',
            absRaw + '.mjs',
          );
        }
        candidates.push(
          path.join(absRaw, 'index.tsx'),
          path.join(absRaw, 'index.ts'),
          path.join(absRaw, 'index.mts'),
          path.join(absRaw, 'index.js'),
          path.join(absRaw, 'index.mjs'),
        );
      }
    }

    for (const cand of candidates) {
      if (queuedDiskPaths.has(diskPathKey(cand))) return cand;
      if (fs.existsSync(cand) && fs.statSync(cand).isFile()) return cand;
    }
    return absRaw;
  }

  function enqueueExternalModule(absTarget, kind = 'code') {
    const normAbs = path.resolve(absTarget);
    const key = diskPathKey(normAbs);
    if (queuedDiskPaths.has(key)) {
      return queuedDiskPaths.get(key);
    }
    const ext = path.extname(normAbs).toLowerCase();
    let extSubRel;
    if (isPathInside(rootDir, normAbs)) {
      extSubRel = toPosix(path.relative(rootDir, normAbs));
    } else {
      extSubRel = `${sha256Hex(normAbs).slice(0, 8)}-${path.basename(normAbs)}`;
    }
    if (kind === 'style') {
      extSubRel = `${extSubRel}.stub.js`;
    } else if (ext === '.ts') {
      extSubRel = extSubRel.slice(0, -3) + '.js';
    } else if (ext === '.mts') {
      extSubRel = extSubRel.slice(0, -4) + '.mjs';
    } else if (ext === '.tsx' || ext === '.jsx') {
      extSubRel = extSubRel.slice(0, -4) + '.js';
    }
    const outRel = `__external/${extSubRel}`;
    const extOutFile = path.join(serverOutDir, outRel);
    queuedDiskPaths.set(key, extOutFile);
    queue.push({
      diskPath: normAbs,
      outFile: extOutFile,
      outRel,
      original: toPosix(path.relative(serverRootDir, normAbs)),
      isStyleStub: kind === 'style',
    });
    return extOutFile;
  }

  while (queue.length > 0) {
    const item = queue.shift();
    const { diskPath, outFile, outRel, original, isStyleStub } = item;
    fs.mkdirSync(path.dirname(outFile), { recursive: true });

    const ext = path.extname(diskPath).toLowerCase();
    let outBuf;
    let decorated = false;

    if (isStyleStub) {
      outBuf = Buffer.from('export default "";\n', 'utf8');
    } else if (ext === '.tsx' || ext === '.jsx') {
      const raw = fs.readFileSync(diskPath, 'utf8');
      const webImportSource = shouldRewriteLocalWorkspaceBareImports
        ? computeModuleImportPath(diskPath, webRuntimePath)
        : '@nulweld/web';
      let compiled = compileTsx(raw, diskPath, {
        importSource: webImportSource,
        runtimeImport: webImportSource,
      });
      compiled = relativizeSourceUrl(compiled, diskPath, rootDir);
      decorated = /__apply(?:Class|Member|Param)Decorators\b/.test(compiled);

      compiled = rewriteImportSpecifiers(compiled, (spec) => {
        if (!spec.startsWith('./') && !spec.startsWith('../')) {
          const libHit = resolveWorkspaceLibSpecifier(workspace, spec);
          if (libHit && !libHit.project.isOfficialPackage && fs.existsSync(libHit.diskPath)) {
            const bundledOutFile = enqueueExternalModule(libHit.diskPath, 'code');
            return computeModuleImportPath(outFile, bundledOutFile);
          }
          if (shouldRewriteLocalWorkspaceBareImports && spec.startsWith('@nulweld/')) {
            const pkgFile = resolveLocalNulweldPackageEntry(spec, resolvedPackagesDir);
            if (pkgFile) return computeModuleImportPath(outFile, pkgFile);
          }
          return spec;
        }
        const absTarget = resolveRelativeServerTarget(diskPath, spec);
        const targetLower = absTarget.toLowerCase();
        if (targetLower.endsWith('.scss') || targetLower.endsWith('.css')) {
          const stubFile = enqueueExternalModule(absTarget, 'style');
          return computeModuleImportPath(outFile, stubFile);
        }
        const targetKey = diskPathKey(absTarget);
        if (queuedDiskPaths.has(targetKey)) {
          return computeModuleImportPath(outFile, queuedDiskPaths.get(targetKey));
        }
        const isTsOrJsx =
          (targetLower.endsWith('.ts') ||
            targetLower.endsWith('.mts') ||
            targetLower.endsWith('.tsx') ||
            targetLower.endsWith('.jsx')) &&
          !targetLower.endsWith('.d.ts') &&
          !targetLower.endsWith('.d.mts');
        const isExternalLocalJs =
          (targetLower.endsWith('.js') || targetLower.endsWith('.mjs')) &&
          !isPathInside(resolvedPackagesDir, absTarget) &&
          !toPosix(absTarget).includes('/node_modules/');
        if (
          (isTsOrJsx || isExternalLocalJs) &&
          fs.existsSync(absTarget) &&
          fs.statSync(absTarget).isFile()
        ) {
          const bundledOutFile = enqueueExternalModule(absTarget, 'code');
          return computeModuleImportPath(outFile, bundledOutFile);
        }
        return computeModuleImportPath(outFile, absTarget);
      });

      outBuf = Buffer.from(compiled, 'utf8');
    } else if (ext === '.ts' || ext === '.mts' || ext === '.js' || ext === '.mjs') {
      const raw = fs.readFileSync(diskPath, 'utf8');
      // In workspace zero-dep mode, resolve local decorators runtime (rebased once to outFile below);
      // in standalone builds emit the portable `@nulweld/server/decorators` specifier.
      const importSource = shouldRewriteLocalWorkspaceBareImports
        ? computeModuleImportPath(diskPath, decoratorsRuntimePath)
        : '@nulweld/server/decorators';
      const isTs = ext === '.ts' || ext === '.mts';
      const shouldTransform = needsDecoratorTransform(raw);

      let compiled;
      if (shouldTransform) {
        const decResult = transformDecoratorsDetailed(raw, { filename: diskPath });
        decorated = Boolean(
          decResult.transformed ||
            decResult.usesClassHelper ||
            decResult.usesMemberHelper ||
            decResult.usesParamHelper,
        );
        compiled = isTs ? stripTsWithTransformFallback(decResult.code, diskPath) : decResult.code;
        if (decResult.usesClassHelper || decResult.usesMemberHelper || decResult.usesParamHelper) {
          const bindings = collectTopLevelBindings(compiled);
          const needed = [];
          if (decResult.usesClassHelper && !bindings.has('__applyClassDecorators')) {
            needed.push('__applyClassDecorators');
          }
          if (decResult.usesMemberHelper && !bindings.has('__applyMemberDecorators')) {
            needed.push('__applyMemberDecorators');
          }
          if (decResult.usesParamHelper && !bindings.has('__applyParamDecorators')) {
            needed.push('__applyParamDecorators');
          }
          compiled = appendServerDecoratorImports(compiled, needed, importSource);
        }
      } else if (isTs) {
        compiled = stripTsWithTransformFallback(raw, diskPath);
      } else {
        compiled = raw;
      }
      compiled = relativizeSourceUrl(compiled, diskPath, rootDir);

      // Rewrite relative imports & optional workspace `@nulweld/*` bare specifiers:
      // - internal serverRootDir .ts/.mts/.tsx/.jsx -> .js/.mjs
      // - external local .ts/.mts/.tsx/.jsx files -> compiled & bundled into __external/
      // - .scss/.css imports -> stubbed into __external/
      // - other external relative paths -> rebased to outFile
      compiled = rewriteImportSpecifiers(compiled, (spec) => {
        if (!spec.startsWith('./') && !spec.startsWith('../')) {
          const libHit = resolveWorkspaceLibSpecifier(workspace, spec);
          if (libHit && !libHit.project.isOfficialPackage && fs.existsSync(libHit.diskPath)) {
            const bundledOutFile = enqueueExternalModule(libHit.diskPath, 'code');
            return computeModuleImportPath(outFile, bundledOutFile);
          }
          if (shouldRewriteLocalWorkspaceBareImports && spec.startsWith('@nulweld/')) {
            const pkgFile = resolveLocalNulweldPackageEntry(spec, resolvedPackagesDir);
            if (pkgFile) return computeModuleImportPath(outFile, pkgFile);
          }
          return spec;
        }
        const absTarget = resolveRelativeServerTarget(diskPath, spec);
        const targetLower = absTarget.toLowerCase();
        if (targetLower.endsWith('.scss') || targetLower.endsWith('.css')) {
          const stubFile = enqueueExternalModule(absTarget, 'style');
          return computeModuleImportPath(outFile, stubFile);
        }

        const targetKey = diskPathKey(absTarget);
        const isInsideServerRoot = isPathInside(serverRootDir, absTarget);
        if (isInsideServerRoot) {
          if (queuedDiskPaths.has(targetKey)) {
            return computeModuleImportPath(outFile, queuedDiskPaths.get(targetKey));
          }
          if (spec.endsWith('.ts')) return spec.slice(0, -3) + '.js';
          if (spec.endsWith('.mts')) return spec.slice(0, -4) + '.mjs';
          if (spec.endsWith('.tsx') || spec.endsWith('.jsx')) return spec.slice(0, -4) + '.js';
          return spec;
        }

        if (queuedDiskPaths.has(targetKey)) {
          return computeModuleImportPath(outFile, queuedDiskPaths.get(targetKey));
        }

        const isTsOrJsx =
          (targetLower.endsWith('.ts') ||
            targetLower.endsWith('.mts') ||
            targetLower.endsWith('.tsx') ||
            targetLower.endsWith('.jsx')) &&
          !targetLower.endsWith('.d.ts') &&
          !targetLower.endsWith('.d.mts');
        const isExternalLocalJs =
          (targetLower.endsWith('.js') || targetLower.endsWith('.mjs')) &&
          !isPathInside(resolvedPackagesDir, absTarget) &&
          !toPosix(absTarget).includes('/node_modules/');
        if (
          (isTsOrJsx || isExternalLocalJs) &&
          fs.existsSync(absTarget) &&
          fs.statSync(absTarget).isFile()
        ) {
          const bundledOutFile = enqueueExternalModule(absTarget, 'code');
          return computeModuleImportPath(outFile, bundledOutFile);
        }

        return computeModuleImportPath(outFile, absTarget);
      });

      outBuf = Buffer.from(compiled, 'utf8');
    } else {
      outBuf = fs.readFileSync(diskPath);
    }

    fs.writeFileSync(outFile, outBuf);
    totalBytes += outBuf.length;
    emittedFiles.push({
      original,
      output: outRel,
      bytes: outBuf.length,
      decorated,
    });
  }

  const entryRel = toPosix(path.relative(serverRootDir, entryPath));
  const entryOutRel = entryRel.endsWith('.ts')
    ? entryRel.slice(0, -3) + '.js'
    : entryRel.endsWith('.mts')
      ? entryRel.slice(0, -4) + '.mjs'
      : (entryRel.endsWith('.tsx') || entryRel.endsWith('.jsx'))
        ? entryRel.slice(0, -4) + '.js'
        : entryRel;
  const compiledEntry = path.join(serverOutDir, entryOutRel);

  if (!silent) {
    const c = createStyler();
    const relOut = toPosix(path.relative(rootDir, compiledEntry));
    const relEntry = toPosix(path.relative(rootDir, entryPath));
    console.log(
      '\n' +
        formatCard({
          title: `NULWELD v${getNulweldVersion()}`,
          subtitle: 'server build',
          lines: [
            '',
            `  ${c.green(GLYPHS.ok)} ${c.bold('Server bundle compiled')}`,
            `  ${c.dim('Entry'.padEnd(10))} ${c.white(relEntry)}`,
            `  ${c.dim('Output'.padEnd(10))} ${c.cyan(relOut)}`,
            `  ${c.dim('Files'.padEnd(10))} ${c.white(`${emittedFiles.length}`)} ${c.dim(`(${formatBytes(totalBytes)})`)}`,
            '',
          ],
        }) +
        '\n',
    );
  }

  return {
    outDir: serverOutDir,
    entry: compiledEntry,
    entryRel: entryOutRel,
    files: emittedFiles,
    totalBytes,
  };
}

/**
 * Directories a build must never clear: every workspace project root and source root, the
 * workspace layout directories (`apps/`, `libs/`, `packages/`) and the `.nulweld` cache. An
 * `--out` (or `project.json` `options.out`) equal to, or containing, any of them is refused,
 * so building one project can never delete another project's sources.
 */
function collectWorkspaceProtectedDirs(workspace, rootDir) {
  const dirs = new Set();
  if (rootDir) dirs.add(path.join(rootDir, '.nulweld'));
  if (!workspace) return [...dirs];
  for (const key of ['appsDir', 'libsDir', 'packagesDir']) {
    const dir = workspace[key];
    if (typeof dir === 'string' && dir && fs.existsSync(dir)) dirs.add(dir);
  }
  const projList = Array.isArray(workspace.projectList)
    ? workspace.projectList
    : Object.values(workspace.projects || {});
  for (const proj of projList) {
    if (proj?.rootDir) dirs.add(proj.rootDir);
    if (proj?.sourceRootDir) dirs.add(proj.sourceRootDir);
  }
  return [...dirs];
}

function safeRealpathOrResolved(targetPath) {
  try {
    return fs.realpathSync(targetPath);
  } catch {
    return path.resolve(targetPath);
  }
}

/**
 * Specifiers the unresolved-import check must leave alone: the caller's `externals` plus the
 * `targets.build.options.externals` of the workspace project rooted at `appDir`.
 * @param {unknown} externals
 * @param {any} workspace
 * @param {string} appDir
 * @returns {string[]}
 */
function collectBuildExternals(externals, workspace, appDir) {
  const out = new Set();
  const add = (list) => {
    for (const item of Array.isArray(list) ? list : typeof list === 'string' ? list.split(',') : []) {
      const spec = typeof item === 'string' ? item.trim() : '';
      if (spec) out.add(spec);
    }
  };
  add(externals);
  const projList = Array.isArray(workspace?.projectList)
    ? workspace.projectList
    : Object.values(workspace?.projects || {});
  const resolvedApp = path.resolve(appDir);
  const realApp = safeRealpathOrResolved(resolvedApp);
  for (const proj of projList) {
    if (!proj?.rootDir) continue;
    if (
      sameDiskPath(proj.rootDir, resolvedApp) ||
      sameDiskPath(safeRealpathOrResolved(proj.rootDir), realApp)
    ) {
      add(proj.targets?.build?.options?.externals);
    }
  }
  return [...out];
}

export async function buildProject({
  dir = 'demo',
  out = 'dist',
  api = null,
  ssrEntry = null,
  minify = false,
  workspaceRoot = null,
  silent = false,
  externals = [],
} = {}) {
  const appDir = path.resolve(process.cwd(), dir);
  const outDir = path.resolve(process.cwd(), out);
  if (!fs.existsSync(appDir) || !fs.statSync(appDir).isDirectory()) {
    throw new Error(`Build source directory does not exist: ${appDir}`);
  }

  const detectedAppWsRoot = findWorkspaceRoot(appDir);
  const rootDir = workspaceRoot ? path.resolve(workspaceRoot) : detectedAppWsRoot;
  assertSafeOutDir(outDir, [appDir, rootDir, process.cwd()]);
  const effectiveAppWsRoot =
    hasWorkspaceConfig(detectedAppWsRoot) && isPathInside(rootDir, detectedAppWsRoot)
      ? detectedAppWsRoot
      : rootDir;
  let workspace = null;
  let workspaceLoadFailed = false;
  try {
    workspace = loadWorkspace(appDir, { rootDir: effectiveAppWsRoot });
  } catch {
    workspace = null;
    workspaceLoadFailed = true;
  }
  assertSafeOutDir(outDir, collectWorkspaceProtectedDirs(workspace, rootDir));
  // Import specifiers that are resolved at runtime on purpose (a module the backend serves, an
  // optional peer of a vendored package): the `externals` option plus the project's own
  // `project.json` `targets.build.options.externals`. An entry ending in `/` or `*` is a prefix.
  const externalSpecifiers = collectBuildExternals(externals, workspace, appDir);
  const isExternalSpecifier = (spec) =>
    externalSpecifiers.some((ext) =>
      ext.endsWith('*') ? spec.startsWith(ext.slice(0, -1)) : ext.endsWith('/') ? spec.startsWith(ext) : spec === ext
    );
  const appPackagesDir = path.join(appDir, 'packages');
  const rootPackagesDir = path.join(rootDir, 'packages');
  const hasAppPackagesDir = fs.existsSync(appPackagesDir) && fs.statSync(appPackagesDir).isDirectory();
  const hasRootPackagesDir = fs.existsSync(rootPackagesDir) && fs.statSync(rootPackagesDir).isDirectory();
  const hasLocalPackagesDir = hasAppPackagesDir || hasRootPackagesDir;
  const packagesDir = hasAppPackagesDir
    ? appPackagesDir
    : hasRootPackagesDir
      ? rootPackagesDir
      : CLI_PACKAGES_DIR;
  const optionalCompilerPath = resolveOptionalDecoratorCompilerPath(packagesDir, rootDir, appDir);
  await preloadDecoratorCompiler({ compilerPath: optionalCompilerPath, required: false });
  const libsDir = workspace?.libsDir || path.join(rootDir, 'libs');
  const appVendorDir = path.join(appDir, 'vendor');
  const rootVendorDir = path.join(rootDir, 'vendor');

  const { config } = readNulweldConfig(appDir, rootDir);
  const npmInfo = loadConsumerNpm(appDir, rootDir);
  const resolveImports = filterShadowedPackageImports(config?.imports || {}, npmInfo.imports, packagesDir, {
    hasLocalPackagesDir,
  });
  for (const [spec, target] of Object.entries(resolveImports)) {
    if (isExternalImportMapUrl(spec)) {
      throw new Error(`External import map URL "${spec}" is not allowed in production build.`);
    }
    if (isExternalImportMapUrl(target)) {
      throw new Error(`External import map URL "${target}" for "${spec}" is not allowed in production build.`);
    }
  }
  const workspaceLibImports = { ...(workspace?.browserLibImports || {}) };
  const baseImports = Object.assign(
    Object.create(null),
    npmInfo.imports,
    workspaceLibImports,
    resolveImports,
  );
  const sortedBaseImportPrefixes = Object.entries(baseImports)
    .filter(([key, target]) => key.endsWith('/') && typeof target === 'string')
    .sort((a, b) => b[0].length - a[0].length);

  function webPathToDisk(webPath) {
    const clean = path.posix.normalize(webPath.startsWith('/') ? webPath : '/' + webPath);
    if (clean.startsWith('/__npm/')) {
      const disk = resolveNpmRequest(clean, npmInfo.npmBaseDir, npmInfo.packageDirs);
      return { disk, root: path.join(npmInfo.npmBaseDir, 'node_modules') };
    }
    if (clean.startsWith('/packages/')) {
      const hit = resolveOfficialPackageAsset(packagesDir, clean.slice('/packages'.length), {
        npmBaseDir: npmInfo.npmBaseDir,
        packageDirs: npmInfo.packageDirs,
      });
      return { disk: hit.blocked ? null : hit.disk, root: hit.root };
    }
    if (clean.startsWith('/libs/')) {
      if (workspaceLoadFailed) {
        return { disk: null, root: libsDir };
      }
      const disk = resolveSafePath(libsDir, clean.slice('/libs'.length));
      if (disk && workspace?.isWorkspace && !isBrowserAccessibleLibFile(workspace, disk)) {
        return { disk: null, root: libsDir };
      }
      return { disk, root: libsDir };
    }
    if (clean.startsWith('/vendor/')) {
      const a = resolveSafePath(appVendorDir, clean.slice('/vendor'.length));
      if (a && fs.existsSync(a)) return { disk: a, root: appVendorDir };
      return { disk: resolveSafePath(rootVendorDir, clean.slice('/vendor'.length)), root: rootVendorDir };
    }
    return { disk: resolveSafePath(appDir, clean), root: appDir };
  }

  function resolveImportSpecifierToWebPath(fromWebPath, spec) {
    if (spec.startsWith('./') || spec.startsWith('../') || spec.startsWith('/')) {
      return resolveWebReference(fromWebPath, spec);
    }
    if (Object.hasOwn(baseImports, spec) && typeof baseImports[spec] === 'string') {
      return baseImports[spec];
    }
    for (const [key, target] of sortedBaseImportPrefixes) {
      if (spec.startsWith(key)) {
        return path.posix.normalize(target + spec.slice(key.length));
      }
    }
    return null;
  }

  const assets = new Map();
  const queue = [];

  function enqueueWebPath(webPath, { isModuleImport = false } = {}) {
    if (!webPath) return null;
    let normalized = path.posix.normalize(webPath.startsWith('/') ? webPath : '/' + webPath);
    let { disk: diskPath, root: mountRoot } = webPathToDisk(normalized);

    let isExistingDir = false;
    if (diskPath && fs.existsSync(diskPath)) {
      try {
        isExistingDir = fs.statSync(diskPath).isDirectory();
      } catch {
        isExistingDir = false;
      }
    }

    if (!diskPath || !fs.existsSync(diskPath) || (isModuleImport && isExistingDir)) {
      const dirBase = normalized === '/' ? '' : (normalized.endsWith('/') ? normalized.slice(0, -1) : normalized);
      const dirBaseExt = path.posix.extname(dirBase).toLowerCase();
      const candidates = [];
      if (!isExistingDir && normalized.endsWith('.js')) {
        candidates.push(normalized.slice(0, -3) + '.tsx', normalized.slice(0, -3) + '.ts');
      } else if (!isExistingDir && normalized.endsWith('.css')) {
        candidates.push(normalized.slice(0, -4) + '.scss');
      } else if (!KNOWN_FILE_EXTENSIONS.has(dirBaseExt)) {
        if (!normalized.endsWith('/')) {
          candidates.push(dirBase + '.tsx', dirBase + '.ts', dirBase + '.js', dirBase + '.mjs');
        }
        if (isModuleImport) {
          candidates.push(
            `${dirBase}/index.tsx`,
            `${dirBase}/index.ts`,
            `${dirBase}/index.js`,
            `${dirBase}/index.mjs`,
          );
        }
      }
      for (const cand of candidates) {
        const hit = webPathToDisk(cand);
        if (hit.disk && fs.existsSync(hit.disk) && fs.statSync(hit.disk).isFile()) {
          normalized = cand;
          diskPath = hit.disk;
          mountRoot = hit.root;
          isExistingDir = false;
          break;
        }
      }
    }

    if (!diskPath || !fs.existsSync(diskPath)) return null;
    const stat = fs.statSync(diskPath);
    if (stat.isDirectory()) {
      if (isModuleImport) return null;
      for (const file of walkFiles(diskPath, new Set(['.git', 'node_modules']))) {
        const base = path.basename(file).toLowerCase();
        if (
          isExcludedBuildFile(mountRoot, file) ||
          base.endsWith('.md') ||
          base === 'sync-styles.mjs'
        ) {
          continue;
        }
        const rel = toPosix(path.relative(diskPath, file));
        enqueueWebPath(path.posix.join(normalized, rel));
      }
      return null;
    }

    if (isExcludedBuildFile(mountRoot, diskPath)) {
      return null;
    }

    const outWebPath = normalizeOutputWebPath(normalized);
    if (assets.has(outWebPath)) return outWebPath;

    const ext = path.extname(diskPath).toLowerCase();
    let content;
    let isText = false;
    try {
      if (ext === '.tsx' || ext === '.jsx') {
        const raw = fs.readFileSync(diskPath, 'utf8');
        content = relativizeSourceUrl(compileTsx(raw, diskPath), diskPath, rootDir);
        isText = true;
      } else if (ext === '.ts' || ext === '.mts') {
        const raw = fs.readFileSync(diskPath, 'utf8');
        content = relativizeSourceUrl(compileTs(raw, diskPath), diskPath, rootDir);
        isText = true;
      } else if (ext === '.scss') {
        const raw = fs.readFileSync(diskPath, 'utf8');
        const scssOpts = buildScssCompileOptions({
          filePath: diskPath,
          mountRoot,
          workspaceRoot: effectiveAppWsRoot,
          workspace,
          workspaceLoadFailed,
          appDir,
          libsDir,
          packagesDir,
          appVendorDir,
          rootVendorDir,
          imports: baseImports,
        });
        const { css } = compileScss(raw, diskPath, scssOpts);
        content = css;
        isText = true;
      } else if (['.js', '.mjs', '.css', '.html', '.htm', '.json', '.svg'].includes(ext)) {
        content = fs.readFileSync(diskPath, 'utf8');
        isText = true;
      } else {
        content = fs.readFileSync(diskPath);
        isText = false;
      }
    } catch (compileErr) {
      if (!silent) {
        const frame = formatCodeFrame(compileErr, {
          filePath: diskPath,
          displayPath: toPosix(path.relative(rootDir, diskPath)),
          rootDir,
        });
        process.stderr.write(`\n${frame.formatted}\n\n`);
      }
      throw compileErr;
    }

    const outExt = path.posix.extname(outWebPath).toLowerCase();
    const record = {
      webPath: outWebPath,
      origWebPath: normalized,
      diskPath,
      ext: outExt,
      isText,
      content,
      deps: new Set(),
      staticJsDeps: new Set(),
      hashable: outExt === '.js' || outExt === '.mjs' || outExt === '.css',
    };
    assets.set(outWebPath, record);
    queue.push(record);
    return outWebPath;
  }

  // Resolve optional standalone SSR entry file (excluded from public client assets)
  let resolvedSsrEntry = null;
  if (ssrEntry && typeof ssrEntry === 'string') {
    const candidates = [
      path.resolve(rootDir, ssrEntry),
      path.resolve(appDir, ssrEntry),
      path.resolve(process.cwd(), ssrEntry),
    ];
    for (const c of candidates) {
      if (fs.existsSync(c) && fs.statSync(c).isFile()) {
        resolvedSsrEntry = c;
        break;
      }
    }
    if (!resolvedSsrEntry) {
      throw new Error(`SSR entry file does not exist: ${ssrEntry}`);
    }
  }
  const ssrEntryNormKey = resolvedSsrEntry
    ? (process.platform === 'win32' ? resolvedSsrEntry.toLowerCase() : resolvedSsrEntry)
    : null;

  // 1. Enqueue all files in appDir (excluding dotfiles, secrets/DBs/logs, manifests, .d.*ts, _*.scss partials, tests, SSR entry, and outDir)
  const buildIgnorePaths = new Set([outDir]);
  if (workspace?.distDir) buildIgnorePaths.add(path.resolve(workspace.distDir));
  for (const file of walkFiles(appDir, new Set(['.git', 'node_modules', 'dist', '.nulweld']), buildIgnorePaths)) {
    if (isExcludedBuildFile(appDir, file)) {
      continue;
    }
    if (ssrEntryNormKey) {
      const fKey = process.platform === 'win32' ? path.resolve(file).toLowerCase() : path.resolve(file);
      if (fKey === ssrEntryNormKey) continue;
    }
    const rel = toPosix(path.relative(appDir, file));
    enqueueWebPath('/' + rel);
  }

  // 2. Enqueue entries declared in nulweld.json imports (npm /__npm/* modules are enqueued on demand in BFS)
  for (const target of Object.values(resolveImports)) {
    if (typeof target !== 'string') continue;
    if (target.endsWith('/')) {
      enqueueWebPath(target.slice(0, -1));
    } else {
      enqueueWebPath(target);
    }
  }

  // 3. BFS trace all transitive JS, CSS, HTML, /__npm/*, and asset string dependencies
  while (queue.length > 0) {
    const rec = queue.shift();

    if (rec.ext === '.js' || rec.ext === '.mjs') {
      const specs = extractImportSpecifiers(rec.content);
      for (const s of specs) {
        const depWeb = resolveImportSpecifierToWebPath(rec.webPath, s.specifier);
        if (depWeb) {
          const depOut = enqueueWebPath(depWeb, { isModuleImport: true });
          if (depOut && assets.has(depOut)) {
            rec.deps.add(depOut);
            if (s.kind !== 'dynamic' && (depOut.endsWith('.js') || depOut.endsWith('.mjs'))) {
              rec.staticJsDeps.add(depOut);
            }
          }
        }
      }
      for (const tok of extractAssetStringTokens(rec.content)) {
        const depWeb = path.posix.normalize(tok.value);
        const depOut = enqueueWebPath(depWeb);
        if (depOut && assets.has(depOut)) {
          rec.deps.add(depOut);
        }
      }
    } else if (rec.ext === '.css') {
      for (const ref of extractCssReferences(rec.content)) {
        const depWeb = resolveWebReference(rec.webPath, ref, { allowBareRelative: true });
        if (depWeb) {
          const depOut = enqueueWebPath(depWeb);
          if (depOut && assets.has(depOut)) {
            rec.deps.add(depOut);
          }
        }
      }
    } else if (rec.ext === '.html' || rec.ext === '.htm') {
      for (const { ref, isModuleImport } of extractHtmlReferences(rec.content)) {
        const depWeb = resolveWebReference(rec.webPath, ref, { allowBareRelative: true });
        if (depWeb) {
          const depOut = enqueueWebPath(depWeb, { isModuleImport });
          if (depOut && assets.has(depOut)) {
            rec.deps.add(depOut);
          }
        }
      }
      // Scan inline `<script type="module">` blocks so their imports are enqueued & hashed
      for (const tag of scanHtmlTags(rec.content)) {
        if (tag.isClose || tag.name !== 'script') continue;
        const attrs = parseHtmlTagAttrs(tag.rawAttrs);
        if (String(attrs.type || '').trim().toLowerCase() !== 'module' || attrs.src) continue;
        const inlineBody = rec.content.slice(tag.bodyStart, tag.bodyEnd);
        if (!inlineBody.trim()) continue;
        for (const s of extractImportSpecifiers(inlineBody)) {
          const depWeb = resolveImportSpecifierToWebPath(rec.webPath, s.specifier);
          if (depWeb) {
            const depOut = enqueueWebPath(depWeb, { isModuleImport: true });
            if (depOut && assets.has(depOut)) {
              rec.deps.add(depOut);
              if (s.kind !== 'dynamic' && (depOut.endsWith('.js') || depOut.endsWith('.mjs'))) {
                rec.staticJsDeps.add(depOut);
              }
            }
          }
        }
      }
    }
  }

  // 4. Compute Merkle SHA-256 8-char hashes for every hashable .js / .css asset.
  // Include minify mode, minifier version salt, and minified output in the hash seed so
  // toggling `--minify` or changing minifier output never reuses an immutable hashed filename.
  const MINIFIER_HASH_SALT = 'minify:v2';
  const rawHashes = new Map();
  for (const [webPath, rec] of assets.entries()) {
    let hashInput = rec.content;
    if (minify && typeof hashInput === 'string') {
      if (rec.ext === '.js' || rec.ext === '.mjs') {
        hashInput = minifyJs(hashInput);
      } else if (rec.ext === '.css') {
        hashInput = minifyCss(hashInput);
      }
    }
    rawHashes.set(webPath, sha256Hex(hashInput));
  }

  function collectTransitiveDeps(startWebPath) {
    const visited = new Set();
    const stack = [startWebPath];
    while (stack.length > 0) {
      const cur = stack.pop();
      if (visited.has(cur)) continue;
      visited.add(cur);
      const r = assets.get(cur);
      if (r) {
        for (const d of r.deps) {
          if (!visited.has(d)) stack.push(d);
        }
      }
    }
    return [...visited].sort();
  }

  const minifySeed = minify ? `${MINIFIER_HASH_SALT}|` : 'minify:off|';
  const webPathToHashed = new Map();
  for (const [webPath, rec] of assets.entries()) {
    if (!rec.hashable) {
      webPathToHashed.set(webPath, webPath);
      continue;
    }
    const deps = collectTransitiveDeps(webPath);
    const combined = minifySeed + deps.map((d) => `${d}:${rawHashes.get(d) || ''}`).join('|');
    const hash8 = sha256Hex(combined).slice(0, 8);
    const ext = path.posix.extname(webPath);
    const base = webPath.slice(0, -ext.length);
    webPathToHashed.set(webPath, `${base}.${hash8}${ext}`);
  }

  function lookupAssetWebPath(webPath, { isModuleImport = false } = {}) {
    const norm = normalizeOutputWebPath(webPath);
    if (webPathToHashed.has(norm)) return norm;
    if (!isModuleImport) return null;
    const dirBase = norm === '/' ? '' : (norm.endsWith('/') ? norm.slice(0, -1) : norm);
    const baseExt = path.posix.extname(dirBase).toLowerCase();
    if (!KNOWN_FILE_EXTENSIONS.has(baseExt)) {
      if (!norm.endsWith('/')) {
        if (webPathToHashed.has(dirBase + '.js')) return dirBase + '.js';
        if (webPathToHashed.has(dirBase + '.mjs')) return dirBase + '.mjs';
      }
      if (webPathToHashed.has(dirBase + '/index.js')) return dirBase + '/index.js';
      if (webPathToHashed.has(dirBase + '/index.mjs')) return dirBase + '/index.mjs';
    }
    return null;
  }

  function lookupHashedPath(webPath, opts) {
    const assetKey = lookupAssetWebPath(webPath, opts);
    return assetKey ? webPathToHashed.get(assetKey) : null;
  }

  // Build rewritten production import map:
  // Always include nulweld.json entries; include referenced /__npm/* entries with hashed paths.
  // For trailing-slash prefix mappings (`@nulweld/styles/`, npm `pkg/`), ALSO emit exact hashed
  // entries for every emitted hashed file under that prefix so production imports never 404.
  const prodImports = {};

  function emitPrefixHashedEntries(prefixSpec, prefixTarget) {
    if (!prefixSpec.endsWith('/') || !prefixTarget.endsWith('/')) return;
    for (const [webPath, rec] of assets.entries()) {
      const hashed = webPathToHashed.get(webPath);
      if (!hashed || hashed === webPath) continue;
      if (webPath.startsWith(prefixTarget)) {
        const sub = webPath.slice(prefixTarget.length);
        if (sub) {
          prodImports[`${prefixSpec}${sub}`] = hashed;
          // Also emit extensionless subpath keys (e.g. `@workspace/lib/utils` & `@workspace/lib/sub`)
          // so extensionless imports work identically in production builds as in dev & Node.
          if (sub.endsWith('.js') || sub.endsWith('.mjs')) {
            const stem = sub.endsWith('.mjs') ? sub.slice(0, -4) : sub.slice(0, -3);
            if (stem && !Object.prototype.hasOwnProperty.call(prodImports, `${prefixSpec}${stem}`)) {
              prodImports[`${prefixSpec}${stem}`] = hashed;
            }
            if (stem.endsWith('/index')) {
              const dirSub = stem.slice(0, -'/index'.length);
              if (
                dirSub &&
                !assets.has(`${prefixTarget}${dirSub}.js`) &&
                !assets.has(`${prefixTarget}${dirSub}.mjs`) &&
                !Object.prototype.hasOwnProperty.call(prodImports, `${prefixSpec}${dirSub}`)
              ) {
                prodImports[`${prefixSpec}${dirSub}`] = hashed;
              }
            }
          }
        }
      }
      if (rec.origWebPath && rec.origWebPath !== webPath && rec.origWebPath.startsWith(prefixTarget)) {
        const origSub = rec.origWebPath.slice(prefixTarget.length);
        if (origSub) {
          prodImports[`${prefixSpec}${origSub}`] = hashed;
        }
      }
    }
  }

  for (const [spec, target] of Object.entries(npmInfo.imports)) {
    if (typeof target !== 'string') continue;
    if (target.endsWith('/')) {
      const hasAnyUnderPrefix = [...assets.keys()].some((w) => w.startsWith(target));
      if (hasAnyUnderPrefix) {
        prodImports[spec] = target;
        emitPrefixHashedEntries(spec, target);
      }
    }
  }
  for (const [spec, target] of Object.entries(npmInfo.imports)) {
    if (typeof target !== 'string' || target.endsWith('/')) continue;
    const norm = normalizeOutputWebPath(path.posix.normalize(target));
    const hashed = lookupHashedPath(norm, { isModuleImport: true });
    if (hashed) {
      prodImports[spec] = hashed;
    }
  }
  // Emit workspace library imports referenced by this app (`libs/*`) with Merkle-hashed output paths
  for (const [spec, target] of Object.entries(workspaceLibImports)) {
    if (typeof target !== 'string') continue;
    if (target.endsWith('/')) {
      const hasAnyUnderPrefix = [...assets.keys()].some((w) => w.startsWith(target));
      if (hasAnyUnderPrefix) {
        prodImports[spec] = target;
        emitPrefixHashedEntries(spec, target);
      }
    }
  }
  for (const [spec, target] of Object.entries(workspaceLibImports)) {
    if (typeof target !== 'string' || target.endsWith('/')) continue;
    const norm = normalizeOutputWebPath(path.posix.normalize(target));
    const hashed = lookupHashedPath(norm, { isModuleImport: true });
    if (hashed) {
      prodImports[spec] = hashed;
    }
  }
  for (const [spec, target] of Object.entries(resolveImports)) {
    if (typeof target !== 'string') continue;
    if (isExternalImportMapUrl(spec)) {
      throw new Error(`External import map URL "${spec}" is not allowed in production build.`);
    }
    if (isExternalImportMapUrl(target)) {
      throw new Error(`External import map URL "${target}" for "${spec}" is not allowed in production build.`);
    }
    if (target.endsWith('/')) {
      prodImports[spec] = target;
      emitPrefixHashedEntries(spec, target);
    }
  }
  for (const [spec, target] of Object.entries(resolveImports)) {
    if (typeof target !== 'string' || target.endsWith('/')) continue;
    if (isExternalImportMapUrl(spec)) {
      throw new Error(`External import map URL "${spec}" is not allowed in production build.`);
    }
    if (isExternalImportMapUrl(target)) {
      throw new Error(`External import map URL "${target}" for "${spec}" is not allowed in production build.`);
    }
    const norm = normalizeOutputWebPath(path.posix.normalize(target));
    prodImports[spec] = lookupHashedPath(norm, { isModuleImport: true }) || norm;
  }

  function mapRef(fromWebPath, rawRef, { allowBareRelative = false, isModuleImport = false } = {}) {
    if (!rawRef || /^(https?:|data:|mailto:|tel:|blob:|javascript:|vbscript:|\/\/|#)/i.test(rawRef)) return rawRef;
    const suffixMatch = rawRef.match(/([?#].*)$/);
    const suffix = suffixMatch ? suffixMatch[1] : '';
    const cleanRef = suffix ? rawRef.slice(0, -suffix.length) : rawRef;
    const isExplicitRelative = cleanRef.startsWith('./') || cleanRef.startsWith('../');
    const isRootRelative = cleanRef.startsWith('/');
    if (!isExplicitRelative && !isRootRelative) {
      if (isModuleImport && cleanRef.endsWith('/')) {
        const resolvedBare = resolveImportSpecifierToWebPath(fromWebPath, cleanRef);
        if (resolvedBare) {
          const hashedBare = lookupHashedPath(resolvedBare, { isModuleImport: true });
          if (hashedBare) {
            return hashedBare + suffix;
          }
        }
      }
      if (!allowBareRelative) {
        return rawRef;
      }
    }
    const resolved = resolveWebReference(fromWebPath, cleanRef, { allowBareRelative });
    if (!resolved) return rawRef;
    const hashed = lookupHashedPath(resolved, { isModuleImport });
    if (!hashed) return rawRef;
    if (isRootRelative) {
      return hashed + suffix;
    }
    const fromDir = path.posix.dirname(webPathToHashed.get(fromWebPath) || fromWebPath);
    let rel = path.posix.relative(fromDir, hashed);
    if (isExplicitRelative && !rel.startsWith('.')) {
      rel = './' + rel;
    }
    return rel + suffix;
  }

  // 4b. Fail the build on module imports that resolve to nothing. They used to be copied into the
  // output verbatim (including `.ts` extensions) with exit code 0, producing a bundle that only
  // breaks in the browser. Checked before the output directory is cleared.
  const unresolvedImports = [];
  // Bare specifiers may also be mapped by an import map the app declares itself in its HTML.
  const htmlMappedSpecifiers = new Set();
  for (const rec of assets.values()) {
    if ((rec.ext !== '.html' && rec.ext !== '.htm') || typeof rec.content !== 'string') continue;
    for (const tag of scanHtmlTags(rec.content)) {
      if (tag.isClose || tag.name !== 'script') continue;
      if (String(parseHtmlTagAttrs(tag.rawAttrs).type || '').trim().toLowerCase() !== 'importmap') continue;
      try {
        const parsed = JSON.parse(rec.content.slice(tag.bodyStart, tag.bodyEnd));
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
        const scopeMaps =
          parsed.scopes && typeof parsed.scopes === 'object' && !Array.isArray(parsed.scopes)
            ? Object.values(parsed.scopes)
            : [];
        for (const map of [parsed.imports, ...scopeMaps]) {
          if (!map || typeof map !== 'object' || Array.isArray(map)) continue;
          for (const key of Object.keys(map)) {
            if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
            htmlMappedSpecifiers.add(key);
          }
        }
      } catch {
        // Malformed import map: handled (replaced) by the HTML rewrite step below.
      }
    }
  }
  const isMappedInHtml = (spec) => {
    if (htmlMappedSpecifiers.has(spec)) return true;
    for (const key of htmlMappedSpecifiers) {
      if (key.endsWith('/') && spec.startsWith(key)) return true;
    }
    return false;
  };
  const realRootDir = safeRealpathOrResolved(rootDir);
  const realAppDir = safeRealpathOrResolved(appDir);
  for (const [webPath, rec] of assets.entries()) {
    if (rec.ext !== '.js' && rec.ext !== '.mjs') continue;
    if (!rec.diskPath || /[\\/]node_modules[\\/]/.test(rec.diskPath)) continue;
    const inLexicalRoot = isPathInside(rootDir, rec.diskPath);
    const inLexicalApp = isPathInside(appDir, rec.diskPath);
    const realDisk = inLexicalRoot ? null : safeRealpathOrResolved(rec.diskPath);
    if (realDisk && /[\\/]node_modules[\\/]/.test(realDisk)) continue;
    const inRealRoot = realDisk !== null && isPathInside(realRootDir, realDisk);
    const inRealApp = realDisk !== null && isPathInside(realAppDir, realDisk);
    if (!inLexicalRoot && !inLexicalApp && !inRealRoot && !inRealApp) continue;
    const diagFile = inLexicalRoot
      ? toPosix(path.relative(rootDir, rec.diskPath))
      : inRealRoot
        ? toPosix(path.relative(realRootDir, realDisk))
        : inLexicalApp
          ? toPosix(path.relative(appDir, rec.diskPath))
          : toPosix(path.relative(realAppDir, realDisk));
    for (const entry of extractImportSpecifiers(rec.content)) {
      if (entry.rewritable === false) continue;
      const spec = entry.specifier;
      if (!spec || /^(https?:|data:|blob:|node:|\/\/)/i.test(spec)) continue;
      const cleanSpec = spec.replace(/[?#].*$/, '');
      if (isExternalSpecifier(cleanSpec)) continue;
      const target = resolveImportSpecifierToWebPath(webPath, cleanSpec);
      if (target && lookupAssetWebPath(target, { isModuleImport: true })) continue;
      if (!target && isMappedInHtml(cleanSpec)) continue;
      unresolvedImports.push({
        file: diagFile,
        spec,
        reason: target ? 'file not found' : 'no import map entry',
      });
    }
  }
  if (unresolvedImports.length > 0) {
    const shown = unresolvedImports.slice(0, 20).map((u) => `  ${u.file}: "${u.spec}" (${u.reason})`);
    const more = unresolvedImports.length > shown.length ? `\n  ... and ${unresolvedImports.length - shown.length} more` : '';
    throw new Error(
      `Build failed: ${unresolvedImports.length} unresolved import${unresolvedImports.length === 1 ? '' : 's'}:\n${shown.join('\n')}${more}\n` +
        'If an import is resolved at runtime on purpose, list it in project.json "targets.build.options.externals" or pass --external <specifier>.'
    );
  }

  // 5. Rewrite JS, CSS, and HTML contents
  // In full-stack (`--api`) builds, isolate public web assets into `<out>/client/` so
  // `WebAppModule` never shares its root with compiled `<out>/server/` code or `ssr-manifest.json`.
  const clientOutDir = api ? path.join(outDir, 'client') : outDir;
  const emittedFiles = [];
  let totalBytes = 0;
  let gzipBytes = 0;

  fs.rmSync(outDir, { recursive: true, force: true });
  fs.mkdirSync(clientOutDir, { recursive: true });

  function collectModulePreloads(htmlRec) {
    const preloads = new Set();
    const visitJs = (webPath) => {
      if (preloads.has(webPath)) return;
      const r = assets.get(webPath);
      if (!r || !(r.ext === '.js' || r.ext === '.mjs')) return;
      preloads.add(webPath);
      for (const dep of r.staticJsDeps) {
        visitJs(dep);
      }
    };

    for (const tag of scanHtmlTags(htmlRec.content)) {
      if (tag.isClose || tag.name !== 'script') continue;
      const attrs = parseHtmlTagAttrs(tag.rawAttrs);
      if (attrs.type && attrs.type.toLowerCase() === 'module' && attrs.src) {
        const resolved = resolveWebReference(htmlRec.webPath, attrs.src, { allowBareRelative: true });
        if (resolved) {
          const entryKey = lookupAssetWebPath(resolved, { isModuleImport: true });
          if (entryKey) visitJs(entryKey);
        }
      }
    }
    for (const dep of htmlRec.staticJsDeps) {
      visitJs(dep);
    }

    return [...preloads]
      .map((w) => webPathToHashed.get(w))
      .filter(Boolean)
      .sort();
  }

  for (const [webPath, rec] of assets.entries()) {
    const finalWebPath = webPathToHashed.get(webPath) || webPath;
    let outputData = rec.content;

    if (rec.ext === '.js' || rec.ext === '.mjs') {
      outputData = rewriteImportSpecifiers(outputData, (spec) => mapRef(webPath, spec, { isModuleImport: true }));
      const assetToks = extractAssetStringTokens(outputData);
      const reps = [];
      for (const tok of assetToks) {
        const hashed = lookupHashedPath(path.posix.normalize(tok.value));
        if (hashed && hashed !== tok.value) {
          reps.push({
            start: tok.start,
            end: tok.end,
            replacement: `${tok.quote}${hashed}${tok.quote}`,
          });
        }
      }
      outputData = applyTextReplacements(outputData, reps);
      if (minify) {
        outputData = minifyJs(outputData);
      }
    } else if (rec.ext === '.css') {
      outputData = rewriteCssUrls(outputData, (ref) =>
        mapRef(webPath, ref, { allowBareRelative: true, isModuleImport: false }),
      );
      if (minify) {
        outputData = minifyCss(outputData);
      }
    } else if (rec.ext === '.html' || rec.ext === '.htm') {
      // Rewrite inline `<script type="module">` import specifiers first (using exact tag spans)
      const inlineReps = [];
      for (const tag of scanHtmlTags(outputData)) {
        if (tag.isClose || tag.name !== 'script') continue;
        const attrs = parseHtmlTagAttrs(tag.rawAttrs);
        if (String(attrs.type || '').trim().toLowerCase() !== 'module' || attrs.src) continue;
        const body = outputData.slice(tag.bodyStart, tag.bodyEnd);
        if (!body.trim()) continue;
        const rewritten = rewriteImportSpecifiers(body, (spec) => mapRef(webPath, spec, { isModuleImport: true }));
        if (rewritten !== body) {
          inlineReps.push({ start: tag.bodyStart, end: tag.bodyEnd, replacement: rewritten });
        }
      }
      if (inlineReps.length > 0) {
        outputData = applyTextReplacements(outputData, inlineReps);
      }

      // Rewrite `<script|link|img|source>` src/href attributes via comment/rawtext-aware tag scanner
      const attrReps = [];
      const attrRe = /([a-zA-Z_:][a-zA-Z0-9_.:-]*)(?:\s*=\s*(?:(")([^"]*)"|(')([^']*)'|([^\s"'=<>`]+)))?/g;
      for (const tag of scanHtmlTags(outputData)) {
        if (tag.isClose) continue;
        if (tag.name !== 'script' && tag.name !== 'link' && tag.name !== 'img' && tag.name !== 'source') {
          continue;
        }
        attrRe.lastIndex = 0;
        let m;
        while ((m = attrRe.exec(tag.rawAttrs)) !== null) {
          const attrName = m[1].toLowerCase();
          if (attrName !== 'src' && attrName !== 'href') continue;
          let rawVal;
          let valStart;
          let valEnd;
          if (m[2] === '"') {
            rawVal = m[3];
            valStart = m.index + m[0].length - rawVal.length - 1;
            valEnd = m.index + m[0].length - 1;
          } else if (m[4] === "'") {
            rawVal = m[5];
            valStart = m.index + m[0].length - rawVal.length - 1;
            valEnd = m.index + m[0].length - 1;
          } else if (m[6] !== undefined) {
            rawVal = m[6];
            valStart = m.index + m[0].length - rawVal.length;
            valEnd = m.index + m[0].length;
          } else {
            continue;
          }
          const isScriptSrc = tag.name === 'script' && attrName === 'src';
          const mapped = mapRef(webPath, rawVal, { allowBareRelative: true, isModuleImport: isScriptSrc });
          if (mapped !== rawVal) {
            attrReps.push({
              start: tag.attrsStart + valStart,
              end: tag.attrsStart + valEnd,
              replacement: mapped,
            });
          }
        }
      }
      if (attrReps.length > 0) {
        outputData = applyTextReplacements(outputData, attrReps);
      }

      // Merge existing `<script type="importmap">` (preserving opening tag attrs like `nonce`, custom imports & scopes)
      const importMapTags = scanHtmlTags(outputData).filter(
        (tag) =>
          !tag.isClose &&
          tag.name === 'script' &&
          String(parseHtmlTagAttrs(tag.rawAttrs).type || '').trim().toLowerCase() === 'importmap',
      );
      const mapImportEntries = (obj) => {
        const out = {};
        if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return out;
        for (const [k, v] of Object.entries(obj)) {
          if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
          if (isExternalImportMapUrl(k)) {
            throw new Error(`External import map URL "${k}" is not allowed in production build.`);
          }
          if (isExternalImportMapUrl(v)) {
            throw new Error(`External import map URL "${v}" for "${k}" is not allowed in production build.`);
          }
          out[k] = typeof v === 'string' && !v.endsWith('/') ? mapRef(webPath, v, { isModuleImport: true }) : v;
        }
        return out;
      };
      const existingMapTag = importMapTags[0] || null;
      if (existingMapTag) {
        // Also reject external/scheme URLs in any secondary `<script type="importmap">` tags
        for (let tIdx = 1; tIdx < importMapTags.length; tIdx++) {
          const extraTag = importMapTags[tIdx];
          let extraParsed = null;
          try {
            extraParsed = JSON.parse(outputData.slice(extraTag.bodyStart, extraTag.bodyEnd));
          } catch {
            // Malformed secondary importmap ignored
          }
          if (extraParsed && typeof extraParsed === 'object' && !Array.isArray(extraParsed)) {
            mapImportEntries(extraParsed.imports);
            if (extraParsed.scopes && typeof extraParsed.scopes === 'object' && !Array.isArray(extraParsed.scopes)) {
              for (const [scopeKey, scopeMap] of Object.entries(extraParsed.scopes)) {
                if (scopeKey === '__proto__' || scopeKey === 'constructor' || scopeKey === 'prototype') continue;
                if (isExternalImportMapUrl(scopeKey)) {
                  throw new Error(`External import map URL "${scopeKey}" is not allowed in production build.`);
                }
                mapImportEntries(scopeMap);
              }
            }
          }
        }
        let mergedPayload = { imports: { ...prodImports } };
        const existingBody = outputData.slice(existingMapTag.bodyStart, existingMapTag.bodyEnd);
        let parsed = null;
        try {
          parsed = JSON.parse(existingBody);
        } catch {
          // Malformed existing importmap replaced with production imports while preserving opening tag attributes
        }
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          const mergedImports = { ...mapImportEntries(parsed.imports), ...prodImports };
          const rest = {};
          for (const [k, v] of Object.entries(parsed)) {
            if (k === '__proto__' || k === 'constructor' || k === 'prototype' || k === 'imports') continue;
            if (k === 'scopes' && v && typeof v === 'object' && !Array.isArray(v)) {
              const nextScopes = {};
              for (const [scopeKey, scopeMap] of Object.entries(v)) {
                if (scopeKey === '__proto__' || scopeKey === 'constructor' || scopeKey === 'prototype') continue;
                if (isExternalImportMapUrl(scopeKey)) {
                  throw new Error(`External import map URL "${scopeKey}" is not allowed in production build.`);
                }
                nextScopes[scopeKey] = mapImportEntries(scopeMap);
              }
              rest.scopes = nextScopes;
            } else {
              rest[k] = v;
            }
          }
          mergedPayload = { ...rest, imports: mergedImports };
        }
        const replacement = `${existingMapTag.openTag}\n${serializeJsonForScript(mergedPayload)}\n  ${existingMapTag.closeTag}`;
        outputData = `${outputData.slice(0, existingMapTag.start)}${replacement}${outputData.slice(existingMapTag.end)}`;
      } else if (Object.keys(prodImports).length > 0) {
        const importMapBlock = `<script type="importmap">\n${serializeJsonForScript({ imports: prodImports })}\n  </script>`;
        outputData = injectIntoHead(outputData, importMapBlock);
      }

      const preloadPaths = collectModulePreloads(rec);
      if (preloadPaths.length > 0) {
        const preloadTags = preloadPaths
          .map((href) => `  <link rel="modulepreload" href="${escapeHtmlAttr(href)}">`)
          .join('\n');
        outputData = injectBeforeHeadClose(outputData, preloadTags);
      }
    }

    const outFile = path.join(clientOutDir, finalWebPath.replace(/^\/+/, ''));
    fs.mkdirSync(path.dirname(outFile), { recursive: true });
    const buf = Buffer.isBuffer(outputData) ? outputData : Buffer.from(outputData, 'utf8');
    fs.writeFileSync(outFile, buf);

    const gz = gzipSync(buf).length;
    totalBytes += buf.length;
    gzipBytes += gz;
    emittedFiles.push({
      original: rec.origWebPath,
      output: finalWebPath,
      bytes: buf.length,
      gzipBytes: gz,
    });
  }

  const manifest = Object.fromEntries(webPathToHashed.entries());

  if (!silent) {
    const c = createStyler();
    const sortedForTable = emittedFiles.slice().sort((a, b) => b.bytes - a.bytes);
    const MAX_ROWS = 18;
    const shown = sortedForTable.slice(0, MAX_ROWS);
    const hiddenCount = Math.max(0, sortedForTable.length - shown.length);

    const colorAsset = (p) => {
      if (p.endsWith('.html') || p.endsWith('.htm')) return c.green(p);
      if (p.endsWith('.css')) return c.magenta(p);
      if (p.endsWith('.js') || p.endsWith('.mjs')) return c.cyan(p);
      return c.dim(p);
    };
    const colorSize = (bytes) =>
      bytes >= 150 * 1024 ? c.yellow(formatBytes(bytes)) : c.white(formatBytes(bytes));

    const tableRows = shown.map((f) => [
      colorAsset(f.output.replace(/^\/+/, '')),
      colorSize(f.bytes),
      c.dim(formatBytes(f.gzipBytes)),
    ]);
    if (hiddenCount > 0) {
      tableRows.push([c.dim(`… +${hiddenCount} more emitted files`), c.dim('—'), c.dim('—')]);
    }

    const relSrc = toPosix(path.relative(rootDir, appDir)) || '.';
    const relOut = toPosix(path.relative(rootDir, clientOutDir)) || '.';
    console.log('');
    console.log(formatTable(['Asset', 'Size', 'Gzip'], tableRows, { align: ['left', 'right', 'right'] }));
    console.log('');
    console.log(
      formatCard({
        title: `NULWELD v${getNulweldVersion()}`,
        subtitle: 'production build',
        lines: [
          '',
          `  ${c.green(GLYPHS.ok)} ${c.bold('Client build complete')}`,
          `  ${c.dim('Source'.padEnd(10))} ${c.white(relSrc)}`,
          `  ${c.dim('Output'.padEnd(10))} ${c.cyan(relOut)}`,
          `  ${c.dim('Assets'.padEnd(10))} ${c.white(String(emittedFiles.length))} files · ${c.bold(formatBytes(totalBytes))} ${c.dim(`(${formatBytes(gzipBytes)} gzip)`)}`,
          '',
        ],
      }),
    );
    console.log('');
  }

  let serverBuild = null;
  let ssrManifestPath = null;
  if (api) {
    serverBuild = await compileServerProject({
      entry: api,
      outDir: path.join(outDir, 'server'),
      packagesDir,
      workspaceRoot: rootDir,
      silent,
    });
    ssrManifestPath = path.join(outDir, 'server', 'ssr-manifest.json');
    fs.writeFileSync(
      ssrManifestPath,
      JSON.stringify(
        {
          clientDir: '../client',
          entryHtml: 'index.html',
          serverEntry: serverBuild.entryRel,
          imports: prodImports,
          manifest,
        },
        null,
        2,
      ) + '\n',
      'utf8',
    );
  } else if (resolvedSsrEntry) {
    const ssrOutDir = path.join(outDir, '.ssr');
    serverBuild = await compileServerProject({
      entry: resolvedSsrEntry,
      outDir: ssrOutDir,
      packagesDir,
      workspaceRoot: rootDir,
      onlyCode: true,
      silent,
    });
    ssrManifestPath = path.join(ssrOutDir, 'ssr-manifest.json');
    fs.writeFileSync(
      ssrManifestPath,
      JSON.stringify(
        {
          mode: 'ssr',
          clientDir: '..',
          entryHtml: 'index.html',
          ssrEntry: serverBuild.entryRel,
          imports: prodImports,
          manifest,
        },
        null,
        2,
      ) + '\n',
      'utf8',
    );
  }

  return {
    outDir,
    clientOutDir,
    manifest,
    prodImports,
    files: emittedFiles,
    totalBytes,
    gzipBytes,
    serverBuild,
    ssrManifestPath,
  };
}
