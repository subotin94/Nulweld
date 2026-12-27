/**
 * Zero-dependency vendored package manager (`add`) with HTTPS-only redirect validation,
 * bounded download streaming, filename allowlist, atomic directory staging,
 * and SHA-256 integrity locking (`nulweld.lock.json`).
 */

import fs from 'node:fs';
import path from 'node:path';
import dns from 'node:dns';
import https from 'node:https';
import net from 'node:net';
import crypto from 'node:crypto';
import {
  FORBIDDEN_VENDOR_FILES,
  INTERNAL_PACKAGE_REWRITES,
  MAX_VENDOR_DOWNLOAD_BYTES,
  MAX_VENDOR_REDIRECTS,
  SAFE_VENDOR_FILENAME_RE,
} from './constants.mjs';
import { cloneSafeJsonValue, sha256Hex, toPosix, walkFiles } from './utils.mjs';
import { rewriteImportSpecifiers } from './lexer.mjs';
import { GLYPHS, createStyler, formatCard, getNulweldVersion } from './terminal.mjs';

const FORBIDDEN_SPECIFIER_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function defineSafeProperty(target, key, value) {
  if (FORBIDDEN_SPECIFIER_KEYS.has(String(key).toLowerCase())) {
    throw new Error(`Refusing forbidden package key: "${key}"`);
  }
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

function writeFileAtomic(filePath, content) {
  const dir = path.dirname(filePath);
  const base = path.basename(filePath);
  const tmpPath = path.join(
    dir,
    `.${base}.tmp-${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`,
  );
  try {
    fs.writeFileSync(tmpPath, content, 'utf8');
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try { fs.rmSync(tmpPath, { force: true }); } catch {}
    throw err;
  }
}

function readExistingJsonObject(filePath, label) {
  if (!fs.existsSync(filePath)) return null;
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch (err) {
    throw new Error(
      `Refusing to overwrite corrupt ${label} at "${filePath}" (${err.message}). Fix or remove the malformed JSON file before running "nulweld add".`,
    );
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(
      `Refusing to overwrite invalid ${label} at "${filePath}": expected a top-level JSON object.`,
    );
  }
  return cloneSafeJsonValue(parsed);
}

function assertSafeSpecifier(specifier) {
  if (typeof specifier !== 'string' || !specifier.trim()) {
    throw new Error('Missing `--as <specifier>` for `nulweld add`');
  }
  const trimmed = specifier.trim();
  if (FORBIDDEN_SPECIFIER_KEYS.has(trimmed.toLowerCase())) {
    throw new Error(`Refusing forbidden package specifier: "${specifier}"`);
  }
  for (const seg of trimmed.replace(/^@/, '').split(/[\\/]+/)) {
    if (FORBIDDEN_SPECIFIER_KEYS.has(seg.toLowerCase())) {
      throw new Error(`Refusing forbidden package specifier: "${specifier}"`);
    }
  }
  return trimmed;
}

function toSafeVendorName(specifier) {
  const checked = assertSafeSpecifier(specifier);
  const cleaned = checked
    .replace(/^@/, '')
    .replace(/[^a-zA-Z0-9._-]+/g, '-')
    .replace(/\.{2,}/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '');
  if (!cleaned || FORBIDDEN_SPECIFIER_KEYS.has(cleaned.toLowerCase())) {
    throw new Error(`Invalid package specifier: "${specifier}"`);
  }
  return cleaned;
}

function isBlockedHostname(rawHost) {
  const h = String(rawHost || '').trim().toLowerCase().replace(/\.+$/, '');
  if (!h) return true;
  return h === 'localhost' || h.endsWith('.localhost');
}

function isPrivateOrReservedIpv4(ip) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip);
  if (!m) return true;
  const a = Number(m[1]);
  const b = Number(m[2]);
  const c = Number(m[3]);
  const d = Number(m[4]);
  if (a > 255 || b > 255 || c > 255 || d > 255) return true;
  if (a === 0) return true; // 0.0.0.0/8 unspecified
  if (a === 10) return true; // 10.0.0.0/8 RFC1918
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 RFC1918
  if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24 IETF protocol assignments
  if (a === 192 && b === 0 && c === 2) return true; // 192.0.2.0/24 TEST-NET-1
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 RFC1918
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 benchmarking
  if (a === 198 && b === 51 && c === 100) return true; // 198.51.100.0/24 TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true; // 203.0.113.0/24 TEST-NET-3
  if (a >= 224) return true; // 224.0.0.0/4 multicast + 240.0.0.0/4 reserved/broadcast
  return false;
}

function parseIpv6Groups(rawIp) {
  let s = String(rawIp || '').trim().toLowerCase();
  if (s.startsWith('[') && s.endsWith(']')) s = s.slice(1, -1);
  // Scoped zone IDs (e.g. fe80::1%eth0) are link-local/non-global
  if (!s || s.includes('%')) return null;

  // Convert trailing embedded IPv4 dotted quad (e.g. ::ffff:127.0.0.1) to two 16-bit hex groups
  const lastColon = s.lastIndexOf(':');
  if (lastColon !== -1 && s.slice(lastColon + 1).includes('.')) {
    const v4Part = s.slice(lastColon + 1);
    const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(v4Part);
    if (!m) return null;
    const octs = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])];
    if (octs.some((o) => o > 255)) return null;
    const hi = ((octs[0] << 8) | octs[1]).toString(16);
    const lo = ((octs[2] << 8) | octs[3]).toString(16);
    s = `${s.slice(0, lastColon)}:${hi}:${lo}`;
  }

  const dblParts = s.split('::');
  if (dblParts.length > 2) return null;
  let groups;
  if (dblParts.length === 2) {
    const left = dblParts[0] ? dblParts[0].split(':') : [];
    const right = dblParts[1] ? dblParts[1].split(':') : [];
    const missing = 8 - (left.length + right.length);
    if (missing < 1) return null;
    groups = [...left, ...new Array(missing).fill('0'), ...right];
  } else {
    groups = s.split(':');
    if (groups.length !== 8) return null;
  }

  const nums = [];
  for (const part of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(part)) return null;
    nums.push(parseInt(part, 16));
  }
  return nums;
}

function isPrivateOrReservedIpv6(ip) {
  const g = parseIpv6Groups(ip);
  if (!g) return true;
  if (g.every((v) => v === 0)) return true; // :: unspecified
  if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0 && g[6] === 0 && g[7] === 1) {
    return true; // ::1 loopback
  }
  if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0xffff) {
    return true; // ::ffff:0:0/96 IPv4-mapped IPv6
  }
  if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0xffff && g[5] === 0) {
    return true; // ::ffff:0:0:0/96 IPv4-translated IPv6
  }
  if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) {
    return true; // ::/96 IPv4-compatible deprecated
  }
  if (g[0] === 0x0064 && g[1] === 0xff9b && ((g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) || g[2] === 0x0001)) {
    return true; // 64:ff9b::/96 & 64:ff9b:1::/48 NAT64
  }
  if (g[0] === 0x0100 && g[1] === 0 && g[2] === 0 && g[3] === 0) return true; // 100::/64 discard
  if (g[0] === 0x2001 && g[1] === 0x0db8) return true; // 2001:db8::/32 documentation
  if (g[0] === 0x2001 && (g[1] & 0xfe00) === 0x0000) return true; // 2001::/23 IETF/Teredo/ORCHID
  if (g[0] === 0x2002) {
    // 2002::/16 6to4: validate embedded IPv4 address
    const embeddedV4 = `${g[1] >> 8}.${g[1] & 0xff}.${g[2] >> 8}.${g[2] & 0xff}`;
    if (isPrivateOrReservedIpv4(embeddedV4)) return true;
  }
  if ((g[0] & 0xfe00) === 0xfc00) return true; // fc00::/7 ULA
  if ((g[0] & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
  if ((g[0] & 0xffc0) === 0xfec0) return true; // fec0::/10 deprecated site-local
  if ((g[0] & 0xff00) === 0xff00) return true; // ff00::/8 multicast
  return false;
}

function isPrivateOrReservedIp(rawIp) {
  let ip = String(rawIp || '').trim();
  if (ip.startsWith('[') && ip.endsWith(']')) ip = ip.slice(1, -1);
  if (net.isIPv4(ip)) return isPrivateOrReservedIpv4(ip);
  if (net.isIPv6(ip)) return isPrivateOrReservedIpv6(ip);
  return true;
}

async function resolveAndValidateVendorHost(urlObj, { allowPrivateNetwork = false, lookupFn = null } = {}) {
  const rawHost =
    urlObj.hostname.startsWith('[') && urlObj.hostname.endsWith(']')
      ? urlObj.hostname.slice(1, -1)
      : urlObj.hostname;
  if (!rawHost) {
    throw new Error(`Refusing vendored package URL with empty hostname: ${urlObj.href}`);
  }

  const ipVer = net.isIP(rawHost);
  if (ipVer !== 0) {
    if (!allowPrivateNetwork && isPrivateOrReservedIp(rawHost)) {
      throw new Error(`Refusing vendored package download from private or reserved IP address: ${rawHost}`);
    }
    return { rawHost, address: rawHost, family: ipVer, isIpLiteral: true };
  }

  if (!allowPrivateNetwork && isBlockedHostname(rawHost)) {
    throw new Error(`Refusing vendored package download from private/local hostname: ${rawHost}`);
  }

  let records;
  if (typeof lookupFn === 'function') {
    records = await lookupFn(rawHost);
  } else {
    records = await dns.promises.lookup(rawHost, { all: true, verbatim: true });
  }
  if (!Array.isArray(records) || records.length === 0) {
    throw new Error(`DNS resolution returned no addresses for ${rawHost}`);
  }

  for (const rec of records) {
    const addr = String(rec?.address || '').trim();
    if (!addr || (!allowPrivateNetwork && isPrivateOrReservedIp(addr))) {
      throw new Error(
        `Refusing vendored package download from private or reserved address ${addr || '(empty)'} resolved for ${rawHost}`
      );
    }
  }

  const primary = records[0];
  const family = primary.family || net.isIP(primary.address);
  return { rawHost, address: primary.address, family, isIpLiteral: false };
}

function parseExpectedSha256Integrity(integrity) {
  if (typeof integrity !== 'string' || !integrity.trim()) {
    throw new Error('Invalid --integrity value: expected a non-empty "sha256-<digest>" string.');
  }
  const trimmed = integrity.trim();
  const m = /^sha256-(.+)$/i.exec(trimmed);
  if (!m) {
    throw new Error(`Invalid --integrity value "${integrity}": only "sha256-<hex|base64>" digests are supported.`);
  }
  const body = m[1].trim();
  if (/^[0-9a-f]{64}$/i.test(body)) {
    return Buffer.from(body, 'hex');
  }
  if (/^[A-Za-z0-9+/]{43}=?$/.test(body)) {
    const decoded = Buffer.from(body, 'base64');
    if (decoded.length === 32) {
      return decoded;
    }
  }
  throw new Error(`Invalid --integrity digest "${integrity}": expected 64-char hex or 32-byte base64 SHA-256.`);
}

function httpsGetPinned(urlObj, pinned, { timeoutMs, maxBytes, ca }) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let activeRes = null;
    const finishErr = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { activeRes?.destroy(); } catch {}
      try { req.destroy(); } catch {}
      reject(err);
    };
    const finishOk = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };

    const reqOpts = {
      protocol: 'https:',
      hostname: pinned.rawHost,
      port: urlObj.port ? Number(urlObj.port) : 443,
      path: `${urlObj.pathname || '/'}${urlObj.search || ''}`,
      method: 'GET',
      agent: false,
      headers: {
        Host: urlObj.host,
        'User-Agent': 'nulweld-cli',
      },
      ...(pinned.isIpLiteral ? {} : { servername: pinned.rawHost }),
      ...(ca !== undefined ? { ca } : {}),
      lookup(_host, opts, cb) {
        const callback = typeof opts === 'function' ? opts : cb;
        const wantAll = typeof opts === 'object' && opts !== null && Boolean(opts.all);
        if (wantAll) {
          callback(null, [{ address: pinned.address, family: pinned.family }]);
        } else {
          callback(null, pinned.address, pinned.family);
        }
      },
    };

    const req = https.request(reqOpts, (res) => {
      activeRes = res;
      const status = res.statusCode || 0;
      const statusText = res.statusMessage || '';

      if (status >= 300 && status < 400) {
        res.resume();
        res.destroy();
        finishOk({ status, statusText, headers: res.headers, rawBuf: null });
        return;
      }

      if (status < 200 || status >= 300) {
        res.resume();
        res.destroy();
        finishErr(new Error(`Failed to fetch ${urlObj.href}: HTTP ${status} ${statusText}`.trim()));
        return;
      }

      const contentLengthHeader = res.headers['content-length'];
      if (contentLengthHeader !== undefined) {
        const declaredLen = Number(Array.isArray(contentLengthHeader) ? contentLengthHeader[0] : contentLengthHeader);
        if (Number.isFinite(declaredLen) && declaredLen > maxBytes) {
          finishErr(
            new Error(`Vendored download from ${urlObj.href} exceeds maximum allowed size of ${maxBytes} bytes`)
          );
          return;
        }
      }

      const chunks = [];
      let total = 0;
      res.on('data', (chunk) => {
        if (settled) return;
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        total += buf.length;
        if (total > maxBytes) {
          finishErr(
            new Error(`Vendored download from ${urlObj.href} exceeds maximum allowed size of ${maxBytes} bytes`)
          );
          return;
        }
        chunks.push(buf);
      });
      res.on('end', () => {
        if (settled) return;
        finishOk({ status, statusText, headers: res.headers, rawBuf: Buffer.concat(chunks, total) });
      });
      res.on('error', (err) => finishErr(err));
    });

    const timer = setTimeout(() => {
      finishErr(new Error(`Timed out after ${timeoutMs}ms while fetching ${urlObj.href}`));
    }, timeoutMs);
    timer.unref();

    req.setTimeout(timeoutMs, () => {
      finishErr(new Error(`Timed out after ${timeoutMs}ms while fetching ${urlObj.href}`));
    });
    req.on('error', (err) => finishErr(err));
    req.end();
  });
}

function rewriteVendoredCoreImports(source) {
  return rewriteImportSpecifiers(source, (spec) => INTERNAL_PACKAGE_REWRITES.get(spec) || spec);
}

async function fetchVendorHttpsWithLimits(initialUrl, {
  maxRedirects = MAX_VENDOR_REDIRECTS,
  timeoutMs = 15000,
  maxBytes = MAX_VENDOR_DOWNLOAD_BYTES,
  allowPrivateNetwork = false,
  lookupFn = null,
  ca = undefined,
} = {}) {
  let currentUrl = initialUrl;
  const deadline = Date.now() + timeoutMs;

  for (let hop = 0; hop <= maxRedirects; hop++) {
    if (currentUrl.protocol !== 'https:') {
      throw new Error(`Refusing non-HTTPS URL for vendored package: ${currentUrl.href}`);
    }

    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) {
      throw new Error(`Timed out after ${timeoutMs}ms while fetching ${initialUrl.href}`);
    }

    const pinned = await resolveAndValidateVendorHost(currentUrl, {
      allowPrivateNetwork,
      lookupFn,
    });

    const resp = await httpsGetPinned(currentUrl, pinned, {
      timeoutMs: Math.max(1, remainingMs),
      maxBytes,
      ca,
    });

    if (resp.status >= 300 && resp.status < 400) {
      const rawLoc = resp.headers.location;
      const location = Array.isArray(rawLoc) ? rawLoc[0] : rawLoc;
      if (!location) {
        throw new Error(`Redirect response (HTTP ${resp.status}) missing Location header for ${currentUrl.href}`);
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

    return { rawBuf: resp.rawBuf, finalUrl: currentUrl };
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
  as: rawSpecifier,
  dir = '.',
  silent = false,
  maxBytes = MAX_VENDOR_DOWNLOAD_BYTES,
  maxRedirects = MAX_VENDOR_REDIRECTS,
  integrity = null,
  allowPrivateNetwork = false,
  lookupFn = null,
  ca = undefined,
} = {}) {
  if (!source) throw new Error('Missing source path or HTTPS URL for `nulweld add`');
  const specifier = assertSafeSpecifier(rawSpecifier);

  let expectedIntegrityBuf = null;
  if (integrity !== null && integrity !== undefined && integrity !== '') {
    expectedIntegrityBuf = parseExpectedSha256Integrity(integrity);
  }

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
  let downloadedRawBuf = null;
  let fileHashes;
  let combinedIntegrity;

  try {
    if (isUrl) {
      const parsed = new URL(source);
      // Pre-validate initial URL filename before network round-trip if it's obviously forbidden
      if (FORBIDDEN_VENDOR_FILES.has(path.posix.basename(parsed.pathname).toLowerCase())) {
        throw new Error(`Refusing to vendor forbidden manifest file: ${path.posix.basename(parsed.pathname)}`);
      }
      const { rawBuf, finalUrl } = await fetchVendorHttpsWithLimits(parsed, {
        maxBytes,
        maxRedirects,
        allowPrivateNetwork: Boolean(allowPrivateNetwork),
        lookupFn,
        ca,
      });
      downloadedRawBuf = rawBuf;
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
        downloadedRawBuf = rawBuf;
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

    writtenFiles.sort((a, b) => a.rel.localeCompare(b.rel));

    fileHashes = Object.create(null);
    for (const f of writtenFiles) {
      defineSafeProperty(fileHashes, f.rel, `sha256-${sha256Hex(f.buf)}`);
    }
    const combinedHex = sha256Hex(
      Object.entries(fileHashes)
        .map(([k, v]) => `${k}:${v}`)
        .join('\n')
    );
    combinedIntegrity = `sha256-${combinedHex}`;

    // Verify optional `--integrity sha256-...` BEFORE swapping staged directory into place
    if (expectedIntegrityBuf) {
      const candidateHexes = [combinedHex];
      if (writtenFiles.length === 1) {
        candidateHexes.push(sha256Hex(writtenFiles[0].buf));
        if (downloadedRawBuf) {
          candidateHexes.push(sha256Hex(downloadedRawBuf));
        }
      }
      const matched = candidateHexes.some((hex) => {
        const candBuf = Buffer.from(hex, 'hex');
        return candBuf.length === expectedIntegrityBuf.length && crypto.timingSafeEqual(expectedIntegrityBuf, candBuf);
      });
      if (!matched) {
        throw new Error(
          `Integrity check failed for "${specifier}": expected ${integrity}, got ${combinedIntegrity}`
        );
      }
    }

    // Validate existing manifests BEFORE swapping staged files so corrupt JSON never causes partial state or config wipe
    const lockPath = path.join(targetDir, 'nulweld.lock.json');
    const resolveJsonPath = path.join(targetDir, 'nulweld.json');
    const existingLock = readExistingJsonObject(lockPath, 'nulweld.lock.json');
    const existingConfig = readExistingJsonObject(resolveJsonPath, 'nulweld.json');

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

    const relNames = writtenFiles.map((f) => f.rel);
    const entryRel =
      relNames.find((n) => n === 'index.js') ||
      relNames.find((n) => n === 'index.mjs') ||
      relNames.find((n) => n === 'index.ts') ||
      relNames.find((n) => n === 'index.tsx') ||
      relNames.find((n) => /\.(js|mjs|ts|tsx)$/i.test(n)) ||
      relNames[0];

    const entryImportPath = `/vendor/${safeName}/${entryRel}`;

    let lockData = { lockfileVersion: 1, packages: Object.create(null) };
    if (existingLock) {
      const safePackages = Object.create(null);
      if (existingLock.packages && typeof existingLock.packages === 'object' && !Array.isArray(existingLock.packages)) {
        for (const [k, v] of Object.entries(existingLock.packages)) {
          if (!FORBIDDEN_SPECIFIER_KEYS.has(k.toLowerCase())) {
            defineSafeProperty(safePackages, k, v);
          }
        }
      }
      lockData = { lockfileVersion: existingLock.lockfileVersion || 1, ...existingLock, packages: safePackages };
    }

    const lockEntry = {
      source,
      vendorDir: `vendor/${safeName}`,
      entry: entryImportPath,
      installedAt: new Date().toISOString(),
      integrity: combinedIntegrity,
      files: fileHashes,
    };
    defineSafeProperty(lockData.packages, specifier, lockEntry);
    writeFileAtomic(lockPath, JSON.stringify(lockData, null, 2) + '\n');

    let resolveConfig = { name: path.basename(targetDir), imports: Object.create(null) };
    if (existingConfig) {
      const safeImports = Object.create(null);
      if (existingConfig.imports && typeof existingConfig.imports === 'object' && !Array.isArray(existingConfig.imports)) {
        for (const [k, v] of Object.entries(existingConfig.imports)) {
          if (!FORBIDDEN_SPECIFIER_KEYS.has(k.toLowerCase())) {
            defineSafeProperty(safeImports, k, v);
          }
        }
      }
      resolveConfig = { name: path.basename(targetDir), ...existingConfig, imports: safeImports };
    }
    defineSafeProperty(resolveConfig.imports, specifier, entryImportPath);
    writeFileAtomic(resolveJsonPath, JSON.stringify(resolveConfig, null, 2) + '\n');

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
  } catch (err) {
    try { fs.rmSync(stageDir, { recursive: true, force: true }); } catch {}
    throw err;
  }
}
