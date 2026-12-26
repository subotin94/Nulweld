/**
 * Zero-dependency vendored package manager (`add`) with HTTPS-only redirect validation,
 * bounded download streaming, filename allowlist, atomic directory staging,
 * and SHA-256 integrity locking (`nulweld.lock.json`).
 */

import fs from 'node:fs';
import path from 'node:path';
import {
  FORBIDDEN_VENDOR_FILES,
  INTERNAL_PACKAGE_REWRITES,
  MAX_VENDOR_DOWNLOAD_BYTES,
  MAX_VENDOR_REDIRECTS,
  SAFE_VENDOR_FILENAME_RE,
} from './constants.mjs';
import { sha256Hex, toPosix, walkFiles } from './utils.mjs';
import { rewriteImportSpecifiers } from './lexer.mjs';
import { GLYPHS, createStyler, formatCard, getNulweldVersion } from './terminal.mjs';

function toSafeVendorName(specifier) {
  const cleaned = specifier
    .trim()
    .replace(/^@/, '')
    .replace(/[^a-zA-Z0-9._-]+/g, '-')
    .replace(/\.{2,}/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '');
  if (!cleaned) {
    throw new Error(`Invalid package specifier: "${specifier}"`);
  }
  return cleaned;
}

function rewriteVendoredCoreImports(source) {
  return rewriteImportSpecifiers(source, (spec) => INTERNAL_PACKAGE_REWRITES.get(spec) || spec);
}

async function fetchVendorHttpsWithLimits(initialUrl, {
  maxRedirects = MAX_VENDOR_REDIRECTS,
  timeoutMs = 15000,
  maxBytes = MAX_VENDOR_DOWNLOAD_BYTES,
} = {}) {
  let currentUrl = initialUrl;

  for (let hop = 0; hop <= maxRedirects; hop++) {
    if (currentUrl.protocol !== 'https:') {
      throw new Error(`Refusing non-HTTPS URL for vendored package: ${currentUrl.href}`);
    }

    const response = await fetch(currentUrl, {
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    });

    if (response.status >= 300 && response.status < 400) {
      try { await response.body?.cancel?.(); } catch {}
      const location = response.headers.get('location');
      if (!location) {
        throw new Error(`Redirect response (HTTP ${response.status}) missing Location header for ${currentUrl.href}`);
      }
      if (hop >= maxRedirects) {
        throw new Error(`Too many redirects (max ${maxRedirects}) while fetching ${initialUrl.href}`);
      }
      let nextUrl;
      try {
        nextUrl = new URL(location, currentUrl);
      } catch {
        throw new Error(`Invalid redirect Location "${location}" while fetching ${currentUrl.href}`);
      }
      if (nextUrl.protocol !== 'https:') {
        throw new Error(`Refusing redirect to non-HTTPS URL: ${nextUrl.href}`);
      }
      currentUrl = nextUrl;
      continue;
    }

    if (!response.ok) {
      try { await response.body?.cancel?.(); } catch {}
      throw new Error(`Failed to fetch ${currentUrl.href}: HTTP ${response.status} ${response.statusText}`);
    }

    const contentLengthHeader = response.headers.get('content-length');
    if (contentLengthHeader !== null) {
      const declaredLen = Number(contentLengthHeader);
      if (Number.isFinite(declaredLen) && declaredLen > maxBytes) {
        try { await response.body?.cancel?.(); } catch {}
        throw new Error(
          `Vendored download from ${currentUrl.href} exceeds maximum allowed size of ${maxBytes} bytes`
        );
      }
    }

    let rawBuf;
    if (response.body && typeof response.body.getReader === 'function') {
      const reader = response.body.getReader();
      const chunks = [];
      let total = 0;
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          const chunkBuf = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
          total += chunkBuf.length;
          if (total > maxBytes) {
            await reader.cancel().catch(() => {});
            throw new Error(
              `Vendored download from ${currentUrl.href} exceeds maximum allowed size of ${maxBytes} bytes`
            );
          }
          chunks.push(chunkBuf);
        }
      } finally {
        reader.releaseLock?.();
      }
      rawBuf = Buffer.concat(chunks, total);
    } else {
      rawBuf = Buffer.from(await response.arrayBuffer());
      if (rawBuf.length > maxBytes) {
        throw new Error(
          `Vendored download from ${currentUrl.href} exceeds maximum allowed size of ${maxBytes} bytes`
        );
      }
    }

    return { rawBuf, finalUrl: currentUrl };
  }

  throw new Error(`Too many redirects while fetching ${initialUrl.href}`);
}

function resolveSafeVendorUrlFilename(urlObj) {
  let rawBase = path.posix.basename(urlObj.pathname || '');
  try {
    rawBase = decodeURIComponent(rawBase);
  } catch {
    throw new Error(`Invalid URL filename encoding in ${urlObj.href}`);
  }
  if (!rawBase || rawBase === '/') {
    return 'index.js';
  }
  if (rawBase.includes('\0') || rawBase.includes('\\') || rawBase.includes('/') || rawBase.includes('..')) {
    throw new Error(`Refusing unsafe vendored filename "${rawBase}" from ${urlObj.href}`);
  }
  if (FORBIDDEN_VENDOR_FILES.has(rawBase.toLowerCase())) {
    throw new Error(`Refusing to vendor forbidden manifest file: ${rawBase}`);
  }
  if (SAFE_VENDOR_FILENAME_RE.test(rawBase)) {
    return rawBase;
  }
  // Extensionless or semver-versioned CDN endpoints (e.g. `https://esm.sh/pkg@1.0.0`) map cleanly to `index.js`
  if (
    (/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(rawBase) && !path.posix.extname(rawBase)) ||
    /^[a-zA-Z0-9][a-zA-Z0-9._-]*@\d+(?:\.\d+)*(?:-[a-zA-Z0-9._-]+)?$/.test(rawBase)
  ) {
    return 'index.js';
  }
  throw new Error(`Refusing disallowed vendored filename "${rawBase}" from ${urlObj.href}`);
}

export async function addPackage({
  source,
  as: specifier,
  dir = '.',
  silent = false,
  maxBytes = MAX_VENDOR_DOWNLOAD_BYTES,
  maxRedirects = MAX_VENDOR_REDIRECTS,
} = {}) {
  if (!source) throw new Error('Missing source path or HTTPS URL for `nulweld add`');
  if (!specifier) throw new Error('Missing `--as <specifier>` for `nulweld add`');

  const targetDir = path.resolve(process.cwd(), dir);
  fs.mkdirSync(targetDir, { recursive: true });

  const safeName = toSafeVendorName(specifier);
  const vendorRoot = path.join(targetDir, 'vendor');
  const destDir = path.join(vendorRoot, safeName);

  const isUrl = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(source);
  if (isUrl) {
    const parsedCheck = new URL(source);
    if (parsedCheck.protocol !== 'https:') {
      throw new Error(`Refusing non-HTTPS URL for vendored package: ${source}`);
    }
  } else {
    const srcPathCheck = path.resolve(process.cwd(), source);
    if (!fs.existsSync(srcPathCheck)) {
      throw new Error(`Source path does not exist: ${srcPathCheck}`);
    }
  }

  fs.mkdirSync(vendorRoot, { recursive: true });
  const stageDir = fs.mkdtempSync(path.join(vendorRoot, `.${safeName}.stage-`));
  const writtenFiles = [];

  try {
    if (isUrl) {
      const parsed = new URL(source);
      // Pre-validate initial URL filename before network round-trip if it's obviously forbidden
      if (FORBIDDEN_VENDOR_FILES.has(path.posix.basename(parsed.pathname).toLowerCase())) {
        throw new Error(`Refusing to vendor forbidden manifest file: ${path.posix.basename(parsed.pathname)}`);
      }
      const { rawBuf, finalUrl } = await fetchVendorHttpsWithLimits(parsed, { maxBytes, maxRedirects });
      const fileName = resolveSafeVendorUrlFilename(finalUrl);
      let finalBuf = rawBuf;
      if (fileName.endsWith('.js') || fileName.endsWith('.mjs')) {
        const rewritten = rewriteVendoredCoreImports(rawBuf.toString('utf8'));
        finalBuf = Buffer.from(rewritten, 'utf8');
      }
      const destFile = path.join(stageDir, fileName);
      fs.writeFileSync(destFile, finalBuf);
      writtenFiles.push({ rel: fileName, buf: finalBuf });
    } else {
      const srcPath = path.resolve(process.cwd(), source);
      const stat = fs.statSync(srcPath);
      if (stat.isFile()) {
        const fileName = path.basename(srcPath);
        if (FORBIDDEN_VENDOR_FILES.has(fileName.toLowerCase())) {
          throw new Error(`Refusing to vendor forbidden manifest file: ${fileName}`);
        }
        const rawBuf = fs.readFileSync(srcPath);
        let finalBuf = rawBuf;
        if (fileName.endsWith('.js') || fileName.endsWith('.mjs')) {
          finalBuf = Buffer.from(rewriteVendoredCoreImports(rawBuf.toString('utf8')), 'utf8');
        }
        fs.writeFileSync(path.join(stageDir, fileName), finalBuf);
        writtenFiles.push({ rel: fileName, buf: finalBuf });
      } else if (stat.isDirectory()) {
        const files = walkFiles(srcPath, new Set(['.git', 'node_modules']));
        for (const file of files) {
          const base = path.basename(file);
          if (FORBIDDEN_VENDOR_FILES.has(base.toLowerCase())) continue;
          const rel = toPosix(path.relative(srcPath, file));
          const destFile = path.join(stageDir, rel);
          fs.mkdirSync(path.dirname(destFile), { recursive: true });
          const rawBuf = fs.readFileSync(file);
          let finalBuf = rawBuf;
          if (file.endsWith('.js') || file.endsWith('.mjs')) {
            finalBuf = Buffer.from(rewriteVendoredCoreImports(rawBuf.toString('utf8')), 'utf8');
          }
          fs.writeFileSync(destFile, finalBuf);
          writtenFiles.push({ rel, buf: finalBuf });
        }
      }
    }

    if (writtenFiles.length === 0) {
      throw new Error(`No files copied from source: ${source}`);
    }

    // Atomically swap staged directory into destDir (preserving existing destDir on any failure)
    let backupDir = null;
    if (fs.existsSync(destDir)) {
      backupDir = path.join(vendorRoot, `.${safeName}.bak-${Date.now()}-${process.pid}`);
      fs.renameSync(destDir, backupDir);
    }
    try {
      fs.renameSync(stageDir, destDir);
      if (backupDir) {
        fs.rmSync(backupDir, { recursive: true, force: true });
      }
    } catch (swapErr) {
      if (backupDir && !fs.existsSync(destDir)) {
        try { fs.renameSync(backupDir, destDir); } catch {}
      }
      throw swapErr;
    }
  } catch (err) {
    try { fs.rmSync(stageDir, { recursive: true, force: true }); } catch {}
    throw err;
  }

  writtenFiles.sort((a, b) => a.rel.localeCompare(b.rel));

  const relNames = writtenFiles.map((f) => f.rel);
  const entryRel =
    relNames.find((n) => n === 'index.js') ||
    relNames.find((n) => n === 'index.mjs') ||
    relNames.find((n) => n === 'index.ts') ||
    relNames.find((n) => n === 'index.tsx') ||
    relNames.find((n) => /\.(js|mjs|ts|tsx)$/i.test(n)) ||
    relNames[0];

  const entryImportPath = `/vendor/${safeName}/${entryRel}`;

  const fileHashes = {};
  for (const f of writtenFiles) {
    fileHashes[f.rel] = `sha256-${sha256Hex(f.buf)}`;
  }
  const combinedIntegrity = `sha256-${sha256Hex(
    Object.entries(fileHashes)
      .map(([k, v]) => `${k}:${v}`)
      .join('\n')
  )}`;

  const lockPath = path.join(targetDir, 'nulweld.lock.json');
  let lockData = { lockfileVersion: 1, packages: {} };
  if (fs.existsSync(lockPath)) {
    try {
      lockData = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
      if (!lockData.packages || typeof lockData.packages !== 'object') {
        lockData.packages = {};
      }
    } catch {
      lockData = { lockfileVersion: 1, packages: {} };
    }
  }

  const lockEntry = {
    source,
    vendorDir: `vendor/${safeName}`,
    entry: entryImportPath,
    installedAt: new Date().toISOString(),
    integrity: combinedIntegrity,
    files: fileHashes,
  };
  lockData.packages[specifier] = lockEntry;
  fs.writeFileSync(lockPath, JSON.stringify(lockData, null, 2) + '\n', 'utf8');

  const resolveJsonPath = path.join(targetDir, 'nulweld.json');
  let resolveConfig = { name: path.basename(targetDir), imports: {} };
  if (fs.existsSync(resolveJsonPath)) {
    try {
      resolveConfig = JSON.parse(fs.readFileSync(resolveJsonPath, 'utf8'));
      if (!resolveConfig.imports || typeof resolveConfig.imports !== 'object') {
        resolveConfig.imports = {};
      }
    } catch {
      resolveConfig = { name: path.basename(targetDir), imports: {} };
    }
  }
  resolveConfig.imports[specifier] = entryImportPath;
  fs.writeFileSync(resolveJsonPath, JSON.stringify(resolveConfig, null, 2) + '\n', 'utf8');

  if (!silent) {
    const c = createStyler();
    console.log(
      '\n' +
        formatCard({
          title: `NULWELD v${getNulweldVersion()}`,
          subtitle: 'add',
          lines: [
            '',
            `  ${c.green(GLYPHS.ok)} ${c.bold(`Vendored ${specifier}`)} ${c.gray(GLYPHS.arrow)} ${c.cyan(entryImportPath)}`,
            `  ${c.dim('Files'.padEnd(11))} ${c.white(String(writtenFiles.length))} ${c.dim('(0 scripts executed · 0 node_modules)')}`,
            `  ${c.dim('Integrity'.padEnd(11))} ${c.dim(combinedIntegrity.slice(0, 44) + '…')}`,
            `  ${c.dim('Lockfile'.padEnd(11))} ${c.white(lockPath)}`,
            '',
          ],
        }) +
        '\n',
    );
  }

  return {
    specifier,
    vendorDir: destDir,
    entry: entryImportPath,
    lockEntry,
    resolveJsonPath,
    lockPath,
  };
}
