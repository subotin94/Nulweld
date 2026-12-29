/**
 * Zero-dependency Vite / Clack-inspired Terminal UI & CLI Logger for `@nulweld/cli`.
 * Provides soft-color ANSI styling, rounded summary cards, aligned tables, Clack step rails,
 * TTY spinners, build-style error code frames, and line-buffered multi-project log prefixing.
 * Honors `NO_COLOR`, `FORCE_COLOR`, `TERM=dumb`, and non-TTY streams automatically.
 */

import fs from 'node:fs';
import path from 'node:path';
import { CLI_PACKAGE_DIR, CLI_REPO_ROOT } from './constants.mjs';
import { isPathInside, isSensitiveOrHiddenPath, validateSafeDiskPath } from './utils.mjs';

export const ANSI = Object.freeze({
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  dim: '\x1b[2m',
  italic: '\x1b[3m',
  underline: '\x1b[4m',
  red: '\x1b[31m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  blue: '\x1b[34m',
  magenta: '\x1b[35m',
  cyan: '\x1b[36m',
  white: '\x1b[37m',
  gray: '\x1b[90m',
  brightRed: '\x1b[91m',
  brightGreen: '\x1b[92m',
  brightYellow: '\x1b[93m',
  brightBlue: '\x1b[94m',
  brightMagenta: '\x1b[95m',
  brightCyan: '\x1b[96m',
});

export const GLYPHS = Object.freeze({
  brand: '◆',
  info: '●',
  ok: '✓',
  warn: '▲',
  err: '✖',
  reload: '↻',
  arrow: '▸',
  step: '◇',
  bar: '│',
  dot: '·',
  dash: '─',
  topLeft: '╭',
  topRight: '╮',
  bottomLeft: '╰',
  bottomRight: '╯',
  railStart: '┌',
  railEnd: '└',
});

const ANSI_STRIP_RE = /\x1b(?:\][^\x07\x1b]*(?:\x07|\x1b\\)|\[[0-9;?]*[ -/]*[@-~]|[@-Z\\-_])/g;
const PROJECT_PALETTE = [
  ANSI.cyan,
  ANSI.magenta,
  ANSI.brightBlue,
  ANSI.green,
  ANSI.yellow,
  ANSI.brightCyan,
];

let cachedVersion = null;

export function getNulweldVersion() {
  if (cachedVersion) return cachedVersion;
  const candidates = [
    path.join(CLI_PACKAGE_DIR, 'package.json'),
    path.join(CLI_REPO_ROOT, 'nulweld.json'),
    path.join(CLI_REPO_ROOT, 'package.json'),
  ];
  for (const p of candidates) {
    try {
      if (fs.existsSync(p)) {
        const parsed = JSON.parse(fs.readFileSync(p, 'utf8'));
        if (typeof parsed?.version === 'string' && parsed.version.trim()) {
          cachedVersion = parsed.version.trim();
          return cachedVersion;
        }
      }
    } catch {}
  }
  cachedVersion = '0.1.0';
  return cachedVersion;
}

export function supportsColor({ colors, stream = process.stdout } = {}) {
  if (typeof colors === 'boolean') return colors;
  if (process.env.NO_COLOR !== undefined && process.env.NO_COLOR !== '') return false;
  if (process.env.FORCE_COLOR !== undefined) {
    return process.env.FORCE_COLOR !== '0' && process.env.FORCE_COLOR.toLowerCase() !== 'false';
  }
  if (process.env.TERM === 'dumb') return false;
  return Boolean(stream && stream.isTTY);
}

export function stripAnsi(value) {
  return String(value ?? '').replace(ANSI_STRIP_RE, '');
}

export function visibleLength(value) {
  return stripAnsi(value).length;
}

export function sanitizeTerminalText(value, allowNewline = false) {
  let str = String(value ?? '').replace(ANSI_STRIP_RE, '');
  if (allowNewline) {
    str = str.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g, '');
  } else {
    str = str.replace(/[\r\n]+/g, ' ').replace(/[\x00-\x1f\x7f-\x9f]/g, '');
  }
  return str;
}

export function createStyler(useColor = supportsColor()) {
  const wrap = (code) => (text) => (useColor ? `${code}${text}${ANSI.reset}` : String(text));
  const link = (text, url) => {
    if (!useColor || !url) return String(text);
    const safeUrl = sanitizeTerminalText(url);
    return `\x1b]8;;${safeUrl}\x07${text}\x1b]8;;\x07`;
  };
  return {
    enabled: useColor,
    bold: wrap(ANSI.bold),
    dim: wrap(ANSI.dim),
    italic: wrap(ANSI.italic),
    underline: wrap(ANSI.underline),
    red: wrap(ANSI.red),
    brightRed: wrap(ANSI.brightRed),
    green: wrap(ANSI.green),
    brightGreen: wrap(ANSI.brightGreen),
    yellow: wrap(ANSI.yellow),
    blue: wrap(ANSI.blue),
    brightBlue: wrap(ANSI.brightBlue),
    magenta: wrap(ANSI.magenta),
    cyan: wrap(ANSI.cyan),
    brightCyan: wrap(ANSI.brightCyan),
    white: wrap(ANSI.white),
    gray: wrap(ANSI.gray),
    brand: (text) => (useColor ? `${ANSI.bold}${ANSI.brightCyan}${text}${ANSI.reset}` : String(text)),
    url: (text, href = text) => {
      const styled = useColor ? `${ANSI.cyan}${text}${ANSI.reset}` : String(text);
      return link(styled, href);
    },
    link,
  };
}

export function formatTime(date = new Date()) {
  const hh = String(date.getHours()).padStart(2, '0');
  const mm = String(date.getMinutes()).padStart(2, '0');
  const ss = String(date.getSeconds()).padStart(2, '0');
  return `${hh}:${mm}:${ss}`;
}

export function formatDuration(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n) || n < 0) return '0ms';
  if (n < 1000) return `${Math.round(n)}ms`;
  if (n < 60000) return `${(n / 1000).toFixed(2)}s`;
  const mins = Math.floor(n / 60000);
  const secs = ((n % 60000) / 1000).toFixed(1);
  return `${mins}m ${secs}s`;
}

export function padEndVisible(str, targetLen) {
  const len = visibleLength(str);
  return len >= targetLen ? String(str) : `${str}${' '.repeat(targetLen - len)}`;
}

export function padStartVisible(str, targetLen) {
  const len = visibleLength(str);
  return len >= targetLen ? String(str) : `${' '.repeat(targetLen - len)}${str}`;
}

/**
 * Truncate an ANSI/OSC-8 styled string to at most `maxCols` visible characters
 * while preserving open escape sequences and cleanly resetting them before the ellipsis.
 */
export function truncateVisible(str, maxCols) {
  const raw = String(str ?? '');
  if (maxCols <= 0) return '';
  if (visibleLength(raw) <= maxCols) return raw;
  if (maxCols === 1) return '…';

  const target = maxCols - 1;
  let out = '';
  let vis = 0;
  let i = 0;
  let hasSgr = false;
  let inOsc8 = false;

  while (i < raw.length && vis < target) {
    if (raw.charCodeAt(i) === 0x1b) {
      ANSI_STRIP_RE.lastIndex = i;
      const m = ANSI_STRIP_RE.exec(raw);
      if (m && m.index === i) {
        const seq = m[0];
        out += seq;
        if (seq.startsWith('\x1b]8;;')) {
          inOsc8 = seq !== '\x1b]8;;\x07' && seq !== '\x1b]8;;\x1b\\';
        } else if (seq === ANSI.reset) {
          hasSgr = false;
        } else if (seq.startsWith('\x1b[')) {
          hasSgr = true;
        }
        i += seq.length;
        continue;
      }
    }
    const cp = raw.codePointAt(i);
    const ch = String.fromCodePoint(cp);
    out += ch;
    vis++;
    i += ch.length;
  }

  if (inOsc8) out += '\x1b]8;;\x07';
  if (hasSgr) out += ANSI.reset;
  return `${out}…`;
}

/**
 * Render a sleek Vite/Clack rounded summary card.
 */
export function formatCard({
  title = '',
  subtitle = '',
  lines = [],
  colors,
  stream = process.stdout,
  indent = '  ',
  minWidth = 54,
  maxWidth = 96,
} = {}) {
  const useColor = supportsColor({ colors, stream });
  const c = createStyler(useColor);
  const isTtyWithCols = Boolean(stream?.isTTY && typeof stream.columns === 'number' && stream.columns > 0);
  const ttyMax = isTtyWithCols ? Math.max(40, stream.columns - indent.length - 4) : null;

  const bodyLines = Array.isArray(lines) ? lines.map((l) => String(l ?? '')) : [];
  let titleBadge = title ? `${c.brand(`${GLYPHS.brand} ${title}`)}${subtitle ? c.dim(` ${GLYPHS.dot} ${subtitle}`) : ''}` : '';
  let titleVis = visibleLength(titleBadge);

  let naturalWidth = Math.max(minWidth, titleVis + 4);
  for (const line of bodyLines) {
    const vLen = visibleLength(line);
    if (vLen + 4 > naturalWidth) naturalWidth = vLen + 4;
  }

  // In interactive narrow TTYs, clamp to available terminal width and truncate overflowing lines cleanly;
  // in non-TTY/pipe streams, allow the box to expand past maxWidth so long paths/URLs never break alignment or get cut off.
  const hardMax = ttyMax !== null ? ttyMax : Math.max(maxWidth, naturalWidth);
  const innerWidth = Math.min(naturalWidth, hardMax);

  if (titleVis > 0 && titleVis + 4 > innerWidth) {
    titleBadge = truncateVisible(titleBadge, Math.max(4, innerWidth - 4));
    titleVis = visibleLength(titleBadge);
  }

  const border = (s) => c.gray(s);
  const topFillLen = Math.max(1, innerWidth - (titleVis ? titleVis + 3 : 0));
  const topLine = titleVis
    ? `${indent}${border(GLYPHS.topLeft + GLYPHS.dash)} ${titleBadge} ${border(GLYPHS.dash.repeat(topFillLen) + GLYPHS.topRight)}`
    : `${indent}${border(GLYPHS.topLeft + GLYPHS.dash.repeat(innerWidth) + GLYPHS.topRight)}`;

  const maxBodyVis = Math.max(1, innerWidth - 2);
  const out = [topLine];
  for (const rawLine of bodyLines) {
    const fitted = visibleLength(rawLine) > maxBodyVis ? truncateVisible(rawLine, maxBodyVis) : rawLine;
    const pad = Math.max(0, maxBodyVis - visibleLength(fitted));
    out.push(`${indent}${border(GLYPHS.bar)} ${fitted}${' '.repeat(pad)} ${border(GLYPHS.bar)}`);
  }
  out.push(`${indent}${border(GLYPHS.bottomLeft + GLYPHS.dash.repeat(innerWidth) + GLYPHS.bottomRight)}`);
  return out.join('\n');
}

/**
 * Render a clean minimal Vite-style aligned table.
 */
export function formatTable(headers, rows, { colors, stream = process.stdout, indent = '  ', align = [] } = {}) {
  const useColor = supportsColor({ colors, stream });
  const c = createStyler(useColor);
  const colCount = headers.length;
  const widths = new Array(colCount).fill(0);

  for (let i = 0; i < colCount; i++) {
    widths[i] = Math.max(widths[i], visibleLength(headers[i] ?? ''));
  }
  for (const row of rows) {
    for (let i = 0; i < colCount; i++) {
      widths[i] = Math.max(widths[i], visibleLength(row[i] ?? ''));
    }
  }

  const formatRow = (cells, isHeader = false) => {
    const parts = [];
    for (let i = 0; i < colCount; i++) {
      const raw = String(cells[i] ?? '');
      const styled = isHeader ? c.dim(c.bold(raw)) : raw;
      const colAlign = align[i] === 'right' ? 'right' : 'left';
      parts.push(colAlign === 'right' ? padStartVisible(styled, widths[i]) : padEndVisible(styled, widths[i]));
    }
    return `${indent}${parts.join('   ')}`.trimEnd();
  };

  const sepWidth = widths.reduce((sum, w) => sum + w, 0) + Math.max(0, colCount - 1) * 3;
  const lines = [
    formatRow(headers, true),
    `${indent}${c.gray(GLYPHS.dash.repeat(sepWidth))}`,
    ...rows.map((r) => formatRow(r, false)),
  ];
  return lines.join('\n');
}

/**
 * Clack-style vertical rail helpers for `init` / `generate` wizards.
 */
export function formatRailStart(title, subtitle = '', { colors, stream = process.stdout, indent = '  ' } = {}) {
  const c = createStyler(supportsColor({ colors, stream }));
  const sub = subtitle ? ` ${c.dim(subtitle)}` : '';
  return `${indent}${c.gray(GLYPHS.railStart)}  ${c.brand(`${GLYPHS.brand} ${title}`)}${sub}`;
}

export function formatRailStep(label, value = '', { colors, stream = process.stdout, indent = '  ', done = true } = {}) {
  const c = createStyler(supportsColor({ colors, stream }));
  const icon = done ? c.cyan(GLYPHS.step) : c.gray(GLYPHS.step);
  const valPart = value ? `  ${c.dim(String(value))}` : '';
  return `${indent}${icon}  ${c.bold(label)}${valPart}`;
}

export function formatRailLine(text = '', { colors, stream = process.stdout, indent = '  ' } = {}) {
  const c = createStyler(supportsColor({ colors, stream }));
  return `${indent}${c.gray(GLYPHS.bar)}  ${text}`;
}

export function formatRailEnd(message, { colors, stream = process.stdout, indent = '  ', ok = true } = {}) {
  const c = createStyler(supportsColor({ colors, stream }));
  const icon = ok ? c.green(GLYPHS.ok) : c.red(GLYPHS.err);
  return `${indent}${c.gray(GLYPHS.railEnd)}  ${icon} ${message}`;
}

/**
 * Zero-dep Braille spinner that cleanly degrades to static text in non-TTY / CI / silent modes.
 */
export function createSpinner(initialText, { colors, stream = process.stdout, silent = false, indent = '  ' } = {}) {
  const useColor = supportsColor({ colors, stream });
  const c = createStyler(useColor);
  const isTty = Boolean(!silent && stream && stream.isTTY && useColor);
  const frames = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];
  let text = String(initialText || '');
  let frameIdx = 0;
  let timer = null;
  let active = false;

  function renderFrame() {
    if (!isTty || !active) return;
    const frame = c.cyan(frames[frameIdx % frames.length]);
    frameIdx++;
    stream.write(`\r\x1b[2K${indent}${frame} ${text}`);
  }

  function start(nextText) {
    if (nextText !== undefined) text = String(nextText);
    if (silent) return api;
    active = true;
    if (isTty) {
      renderFrame();
      if (!timer) {
        timer = setInterval(renderFrame, 80);
        timer.unref();
      }
    }
    return api;
  }

  function clearTimer() {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
    active = false;
  }

  function finish(glyph, colorFn, finalText) {
    const outText = finalText !== undefined ? String(finalText) : text;
    clearTimer();
    if (silent) return api;
    const line = `${indent}${colorFn(glyph)} ${outText}\n`;
    if (isTty) {
      stream.write(`\r\x1b[2K${line}`);
    } else {
      stream.write(line);
    }
    return api;
  }

  const api = {
    start,
    update(nextText) {
      text = String(nextText ?? '');
      if (isTty && active) renderFrame();
      return api;
    },
    succeed(finalText) {
      return finish(GLYPHS.ok, c.green, finalText);
    },
    warn(finalText) {
      return finish(GLYPHS.warn, c.yellow, finalText);
    },
    fail(finalText) {
      return finish(GLYPHS.err, c.red, finalText);
    },
    stop() {
      const wasActive = active;
      clearTimer();
      if (isTty && wasActive) {
        stream.write('\r\x1b[2K');
      }
      return api;
    },
  };

  return api;
}

function normalizeFileLocationCandidate(rawPath) {
  let s = String(rawPath || '').trim();
  if (/^file:\/\//i.test(s)) {
    // Handle both Windows `file:///C:/path` and POSIX `file:///home/user/path` safely on every OS
    if (/^file:\/\/\/[a-zA-Z]:/i.test(s)) {
      s = s.slice(8);
    } else {
      s = s.replace(/^file:\/\/(?:localhost)?/i, '');
    }
    try {
      s = decodeURIComponent(s);
    } catch {}
  }
  return s;
}

function pickPrimaryErrorMessage(rawMessage) {
  const lines = String(rawMessage ?? '')
    .split(/\r?\n/)
    .map((l) => sanitizeTerminalText(l).trim())
    .filter(Boolean);
  if (lines.length === 0) return 'Compilation failed';

  // Prefer explicit JS/Node error headlines (e.g. `SyntaxError: ...`, `TypeError: ...`, `Error: ...`)
  // over Node ExperimentalWarning noise or bare file:line headers in stderr dumps.
  const errLine = lines.find((l) =>
    /^(?:[A-Z][a-zA-Z]*Error|DOMException|AggregateError|AssertionError)(?:\s*\[[^\]]+\])?:\s+/.test(l),
  );
  if (errLine) return errLine;

  const nonNoise = lines.find(
    (l) =>
      !/^\(node:\d+\)\s+ExperimentalWarning:/i.test(l) &&
      !/^\(Use `node --trace-warnings/i.test(l) &&
      !/^at\s+/.test(l) &&
      !/^\^+$/.test(l),
  );
  return nonNoise || lines[0];
}

/**
 * Extract structured `{ file, line, column, message, detail, kind, fileFromError }` from compiler / runtime errors.
 */
export function parseErrorLocation(err, fallbackFile = null) {
  const rawMessage = err instanceof Error ? err.message : String(err ?? 'Unknown error');
  const firstLineMsg = pickPrimaryErrorMessage(rawMessage);
  const stack = err instanceof Error && typeof err.stack === 'string' ? err.stack : '';

  const structuredFile =
    err && typeof err === 'object' && typeof err.file === 'string' && err.file.trim()
      ? normalizeFileLocationCandidate(err.file.trim())
      : null;

  let parsedFile = structuredFile;
  let line = Number.isInteger(err?.line) && err.line > 0 ? err.line : null;
  let column =
    Number.isInteger(err?.column) && err.column > 0
      ? err.column
      : (Number.isInteger(err?.col) && err.col > 0 ? err.col : null);

  const fileLocPattern =
    '((?:file:\\/\\/\\/?)?(?:[a-zA-Z]:)?[^\\s()"\'`<>]+?\\.(?:tsx|ts|mts|jsx|js|mjs|scss|css|html|json)):(\\d+)(?::(\\d+))?';
  const trailingInLocRe = new RegExp(`\\bin\\s+${fileLocPattern}`, 'gi');
  const fileLocRe = new RegExp(fileLocPattern, 'gi');

  const isSkippedInternal = (candFile, skipInternal) =>
    skipInternal &&
    /packages[\\/](?:cli|server)[\\/]/.test(candFile) &&
    fallbackFile &&
    !/packages[\\/](?:cli|server)[\\/]/.test(fallbackFile);

  const scanFileLocations = (text, skipInternal = false) => {
    // Prefer the trailing `in <path>:<line>:<col>` suffix emitted by compilers over earlier
    // user-controlled text inside the error message (e.g. SCSS `@error "..."`).
    trailingInLocRe.lastIndex = 0;
    let lastInMatch = null;
    let m;
    while ((m = trailingInLocRe.exec(text)) !== null) {
      const candFile = normalizeFileLocationCandidate(m[1]);
      if (isSkippedInternal(candFile, skipInternal)) continue;
      lastInMatch = { candFile, line: Number(m[2]), column: m[3] ? Number(m[3]) : null };
    }
    if (lastInMatch) {
      if (!parsedFile) parsedFile = lastInMatch.candFile;
      if (line === null) {
        line = lastInMatch.line;
        if (lastInMatch.column !== null) column = lastInMatch.column;
      }
      return true;
    }

    fileLocRe.lastIndex = 0;
    while ((m = fileLocRe.exec(text)) !== null) {
      const candFile = normalizeFileLocationCandidate(m[1]);
      if (isSkippedInternal(candFile, skipInternal)) continue;
      if (!parsedFile) parsedFile = candFile;
      if (line === null) {
        line = Number(m[2]);
        if (m[3]) column = Number(m[3]);
      }
      return true;
    }
    return false;
  };

  // Prefer structured compiler `err.file`/`err.line`/`err.column` over regex-scanning untrusted
  // `err.message`; only scan `rawMessage` / `stack` when structured file metadata is absent.
  if (!structuredFile) {
    scanFileLocations(rawMessage, false);

    // Pattern 1: `(line 12, col 5)` or `at line 12, column 5` or `line 12:5`
    if (line === null) {
      const mLineCol = rawMessage.match(/\bline\s+(\d+)(?:\s*[,:]\s*(?:col(?:umn)?\s*)?(\d+))?/i);
      if (mLineCol) {
        line = Number(mLineCol[1]);
        if (mLineCol[2]) column = Number(mLineCol[2]);
      }
    }

    // Pattern 2: `at 12:5` or `(12:5)` in message
    if (line === null) {
      const mParen = firstLineMsg.match(/(?:at\s+|\()(\d+):(\d+)\)?/);
      if (mParen) {
        line = Number(mParen[1]);
        column = Number(mParen[2]);
      }
    }

    // Pattern 3: Fallback to stack trace only if message had no file/line location
    // and isn't already a serialized multi-line stderr/stack dump from a child process.
    if (line === null && stack && !/\r?\n\s+at\s+/.test(rawMessage)) {
      scanFileLocations(stack, true);
    }
  }

  const file = parsedFile || fallbackFile || null;

  let kind = typeof err?.kind === 'string' && err.kind.trim() ? err.kind.trim() : 'Error';
  if (kind === 'Error') {
    if (file) {
      const ext = path.extname(file).toLowerCase();
      if (ext === '.scss' || ext === '.css') kind = 'SCSS Compile Error';
      else if (ext === '.tsx' || ext === '.jsx') kind = 'TSX Compile Error';
      else if (ext === '.ts' || ext === '.mts') kind = 'TypeScript Compile Error';
      else if (ext === '.json') kind = 'JSON Parse Error';
    }
    if (/scss/i.test(firstLineMsg)) kind = 'SCSS Compile Error';
    else if (/jsx|tsx/i.test(firstLineMsg)) kind = 'TSX Compile Error';
    else if (/decorator|typescript/i.test(firstLineMsg)) kind = 'TypeScript Compile Error';
  }

  return {
    kind,
    message: firstLineMsg || 'Compilation failed',
    detail: rawMessage,
    file,
    fileFromError: Boolean(parsedFile),
    line: Number.isInteger(line) && line > 0 ? line : null,
    column: Number.isInteger(column) && column > 0 ? column : null,
  };
}

function summarizeErrorDetail(detail, headline, maxLines = 6) {
  if (!detail) return [];
  const rawLines = String(detail)
    .split(/\r?\n/)
    .map((l) => sanitizeTerminalText(l).trimEnd())
    .filter((l) => l.trim().length > 0);
  const filtered = [];
  for (const line of rawLines) {
    const trimmed = line.trim();
    if (trimmed === headline) continue;
    if (/^\(node:\d+\)\s+ExperimentalWarning:/i.test(trimmed)) continue;
    if (/^\(Use `node --trace-warnings/i.test(trimmed)) continue;
    if (/^\s*at\s+.*node:internal\//.test(line)) continue;
    filtered.push(trimmed);
    if (filtered.length >= maxLines) break;
  }
  return filtered;
}

/**
 * Render a Vite/esbuild-style console build error with source snippet and caret pointer.
 * Returns `{ formatted, structured }` so both terminal and browser error overlay share the same data.
 */
export function formatCodeFrame(
  errOrInfo,
  {
    filePath = null,
    displayPath = null,
    rootDir = null,
    source = null,
    project = null,
    contextLines = 2,
    colors,
    stream = process.stderr,
    indent = '  ',
  } = {}
) {
  let parsed;
  if (errOrInfo && typeof errOrInfo === 'object' && !(errOrInfo instanceof Error) && 'message' in errOrInfo) {
    const detailText = String(errOrInfo.detail || errOrInfo.message || '');
    const inferred =
      errOrInfo.line == null && detailText
        ? parseErrorLocation(detailText, errOrInfo.file || filePath || null)
        : null;
    parsed = {
      kind: errOrInfo.kind || inferred?.kind || 'Build Error',
      message:
        errOrInfo.message && errOrInfo.message !== detailText
          ? String(errOrInfo.message)
          : (inferred?.message || String(errOrInfo.message || 'Unknown error')),
      detail: detailText,
      file: (inferred?.fileFromError ? inferred.file : null) || errOrInfo.file || filePath || null,
      fileFromError: Boolean(inferred?.fileFromError),
      line: errOrInfo.line ?? inferred?.line ?? null,
      column: errOrInfo.column ?? inferred?.column ?? null,
    };
  } else {
    parsed = parseErrorLocation(errOrInfo, filePath);
  }

  // Prefer the actual failing file parsed from the error (e.g. an imported SCSS partial) over the caller's fallback `filePath`.
  const resolvedCallerFile = filePath ? path.resolve(filePath) : null;
  let absFile = parsed.fileFromError && parsed.file ? parsed.file : (filePath || parsed.file);
  if (absFile && !path.isAbsolute(absFile) && rootDir) {
    const fromRoot = path.resolve(rootDir, absFile);
    if (validateSafeDiskPath(rootDir, fromRoot) && fs.existsSync(fromRoot)) {
      absFile = fromRoot;
    }
  }
  const sameAsCaller =
    Boolean(resolvedCallerFile && absFile) &&
    (process.platform === 'win32'
      ? path.resolve(absFile).toLowerCase() === resolvedCallerFile.toLowerCase()
      : path.resolve(absFile) === resolvedCallerFile);

  let shownFile;
  if (sameAsCaller && displayPath) {
    shownFile = displayPath;
  } else if (parsed.fileFromError && absFile) {
    if (rootDir && path.isAbsolute(absFile) && isPathInside(rootDir, absFile)) {
      shownFile = path.relative(rootDir, absFile).split(path.sep).join('/');
    } else {
      shownFile = String(parsed.file).split(path.sep).join('/');
    }
  } else {
    shownFile = displayPath || parsed.file || filePath || '';
  }

  let rawSource = typeof source === 'string' && (!parsed.fileFromError || sameAsCaller) ? source : null;
  if (rawSource === null && absFile) {
    let safeReadPath = absFile;
    if (rootDir) {
      const candidate = path.isAbsolute(absFile) ? absFile : path.resolve(rootDir, absFile);
      safeReadPath = isPathInside(rootDir, candidate) ? validateSafeDiskPath(rootDir, candidate) : null;
    }
    if (safeReadPath) {
      const checkRoot = rootDir ? path.resolve(rootDir) : path.dirname(path.resolve(safeReadPath));
      if (
        isSensitiveOrHiddenPath(checkRoot, safeReadPath, {
          allowWellKnown: false,
          includeLogs: true,
        })
      ) {
        safeReadPath = null;
      } else if (rootDir) {
        try {
          const realRoot = fs.realpathSync(checkRoot);
          const realTarget = fs.realpathSync(safeReadPath);
          if (
            !isPathInside(realRoot, realTarget) ||
            isSensitiveOrHiddenPath(realRoot, realTarget, {
              allowWellKnown: false,
              includeLogs: true,
            })
          ) {
            safeReadPath = null;
          }
        } catch {
          safeReadPath = null;
        }
      }
    }
    if (safeReadPath) {
      try {
        if (fs.existsSync(safeReadPath) && fs.statSync(safeReadPath).isFile()) {
          rawSource = fs.readFileSync(safeReadPath, 'utf8');
        }
      } catch {}
    }
  }

  const useColor = supportsColor({ colors, stream });
  const c = createStyler(useColor);
  const locSuffix = parsed.line ? `:${parsed.line}${parsed.column ? `:${parsed.column}` : ''}` : '';
  const locLabel = shownFile ? `${sanitizeTerminalText(shownFile)}${locSuffix}` : '';
  const projBadge = project ? `${c.bold(c.red(sanitizeTerminalText(project)))}  ` : '';
  const safeMsg = sanitizeTerminalText(parsed.message);

  const outLines = [];
  const ts = c.dim(formatTime());
  outLines.push(
    `${indent}${ts}  ${c.red(GLYPHS.err)}  ${projBadge}${c.bold(c.red(sanitizeTerminalText(parsed.kind)))}${locLabel ? `  ${c.cyan(locLabel)}` : ''}`
  );
  outLines.push(`${indent}           ${c.white(safeMsg)}`);

  const frameEntries = [];
  if (rawSource && parsed.line) {
    const srcLines = rawSource.replace(/\r\n/g, '\n').split('\n');
    const clampedLine = Math.min(Math.max(1, parsed.line), Math.max(1, srcLines.length));
    const startLine = Math.max(1, clampedLine - contextLines);
    const endLine = Math.min(srcLines.length, clampedLine + contextLines);
    const gutterWidth = Math.max(3, String(endLine).length);
    const padGutter = ' '.repeat(gutterWidth);

    outLines.push(`${indent}         ${padGutter} ${c.gray(GLYPHS.bar)}`);
    for (let ln = startLine; ln <= endLine; ln++) {
      const safeRawCode = sanitizeTerminalText(srcLines[ln - 1] ?? '');
      const expanded = safeRawCode.replace(/\t/g, '  ');
      const isTarget = ln === clampedLine;
      const marker = isTarget ? c.red('>') : ' ';
      const numStr = String(ln).padStart(gutterWidth);
      const renderedNum = isTarget ? c.red(c.bold(numStr)) : c.gray(numStr);
      const renderedCode = isTarget ? c.white(expanded) : c.dim(expanded);
      outLines.push(`${indent}       ${marker} ${renderedNum} ${c.gray(GLYPHS.bar)} ${renderedCode}`);
      frameEntries.push({ line: ln, text: expanded, active: isTarget });

      if (isTarget) {
        let colIdx;
        if (parsed.column) {
          const rawPrefix = safeRawCode.slice(0, Math.max(0, parsed.column - 1));
          const tabsBefore = (rawPrefix.match(/\t/g) || []).length;
          colIdx = Math.max(0, parsed.column - 1 + tabsBefore);
        } else {
          colIdx = Math.max(0, expanded.search(/\S/));
        }
        const pointer = `${' '.repeat(Math.min(colIdx, Math.max(0, expanded.length)))}${c.red(c.bold('^'))}`;
        outLines.push(`${indent}         ${padGutter} ${c.gray(GLYPHS.bar)} ${pointer}`);
      }
    }
    outLines.push(`${indent}         ${padGutter} ${c.gray(GLYPHS.bar)}`);
  }

  const detailExcerpt = frameEntries.length === 0 ? summarizeErrorDetail(parsed.detail, safeMsg) : [];
  if (detailExcerpt.length > 0) {
    outLines.push(`${indent}           ${c.gray(GLYPHS.bar)}`);
    for (const dLine of detailExcerpt) {
      outLines.push(`${indent}           ${c.gray(GLYPHS.bar)} ${c.dim(dLine)}`);
    }
  }

  return {
    formatted: outLines.join('\n'),
    structured: {
      kind: parsed.kind,
      project: project || null,
      file: shownFile || null,
      line: parsed.line,
      column: parsed.column,
      message: safeMsg,
      detail: detailExcerpt.length > 0 ? detailExcerpt.join('\n') : null,
      frame: frameEntries,
      timestamp: new Date().toISOString(),
    },
  };
}

/**
 * Deterministic color-coded project prefixer & line-buffered stream multiplexer.
 */
export function createProjectPrefixer({ colors, stream = process.stdout, minWidth = 8 } = {}) {
  const useColor = supportsColor({ colors, stream });
  const c = createStyler(useColor);
  const assigned = new Map();
  let nextIdx = 0;
  let width = minWidth;

  function register(name) {
    const key = String(name || 'nulweld');
    if (!assigned.has(key)) {
      assigned.set(key, PROJECT_PALETTE[nextIdx % PROJECT_PALETTE.length]);
      nextIdx++;
      if (key.length > width) width = Math.min(20, key.length);
    }
    return assigned.get(key);
  }

  function formatTag(name) {
    const key = String(name || 'nulweld');
    const color = register(key);
    const padded = key.padEnd(width);
    if (!useColor) return `${padded} ${GLYPHS.bar}`;
    return `${color}${ANSI.bold}${padded}${ANSI.reset} ${ANSI.gray}${GLYPHS.bar}${ANSI.reset}`;
  }

  function formatLine(name, text, { timestamp = true } = {}) {
    const tag = formatTag(name);
    const ts = timestamp ? `${c.dim(formatTime())}  ` : '';
    return `  ${ts}${tag} ${text}`;
  }

  function pipeStream(name, readable, { targetStream = process.stdout, onLine = null, filter = null } = {}) {
    if (!readable) return () => {};
    register(name);
    let buffer = '';

    const emitLine = (rawLine) => {
      const cleaned = rawLine.replace(/\r$/, '');
      if (cleaned === '') return;
      if (typeof onLine === 'function') onLine(cleaned);
      if (typeof filter === 'function' && !filter(cleaned)) return;
      const tag = formatTag(name);
      // If child output starts with a timestamp (e.g. @nulweld/server Logger `HH:MM:SS.mmm  ...`),
      // hoist HH:MM:SS before the project tag so every `│` rail aligns vertically across all apps.
      const tsMatch = cleaned.match(/^\s*(?:\x1b\[[0-9;]*m)*(\d{2}:\d{2}:\d{2})(?:\.\d{3})?(?:\x1b\[0m)?\s+(.*)$/);
      const out = tsMatch
        ? `  ${c.dim(tsMatch[1])}  ${tag} ${tsMatch[2]}\n`
        : `  ${c.dim(formatTime())}  ${tag} ${cleaned}\n`;
      targetStream.write(out);
    };

    const onData = (chunk) => {
      buffer += chunk.toString('utf8');
      let nl = buffer.indexOf('\n');
      while (nl !== -1) {
        const line = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 1);
        emitLine(line);
        nl = buffer.indexOf('\n');
      }
    };

    const onEnd = () => {
      if (buffer.length > 0) {
        emitLine(buffer);
        buffer = '';
      }
    };

    readable.on('data', onData);
    readable.on('end', onEnd);

    return () => {
      readable.off('data', onData);
      readable.off('end', onEnd);
    };
  }

  return {
    register,
    formatTag,
    formatLine,
    pipeStream,
  };
}

/**
 * High-level Vite-style CLI logger for dev, watcher, build, runner, and workspace commands.
 */
export function createCliLogger({
  colors,
  verbose = false,
  silent = false,
  stream = process.stdout,
  errStream = process.stderr,
} = {}) {
  const useColor = supportsColor({ colors, stream });
  const c = createStyler(useColor);
  let isVerbose = Boolean(verbose);

  function write(line, isErr = false) {
    if (silent) return;
    const target = isErr ? errStream : stream;
    target.write(`${line}\n`);
  }

  function formatPrefix(glyph, colorFn, tag) {
    const ts = c.dim(formatTime());
    const tagPart = tag ? `  ${c.bold(tag)}` : '';
    return `  ${ts}  ${colorFn(glyph)}${tagPart}`;
  }

  return {
    c,
    colors: useColor,
    get verbose() {
      return isVerbose;
    },
    setVerbose(next) {
      isVerbose = Boolean(next);
    },
    raw(text, isErr = false) {
      if (silent) return;
      write(String(text), isErr);
    },
    blank() {
      if (!silent) stream.write('\n');
    },
    info(message, tag = '') {
      write(`${formatPrefix(GLYPHS.info, c.cyan, tag)}  ${message}`);
    },
    ok(message, tag = '') {
      write(`${formatPrefix(GLYPHS.ok, c.green, tag)}  ${message}`);
    },
    warn(message, tag = '') {
      write(`${formatPrefix(GLYPHS.warn, c.yellow, tag)}  ${c.yellow(message)}`, true);
    },
    error(message, tag = '') {
      write(`${formatPrefix(GLYPHS.err, c.red, tag)}  ${c.red(message)}`, true);
    },
    reload(message, tag = '') {
      write(`${formatPrefix(GLYPHS.reload, c.cyan, tag)}  ${message}`);
    },
    debug(message, tag = '') {
      if (!isVerbose) return;
      write(`${formatPrefix(GLYPHS.brand, c.magenta, tag)}  ${c.dim(message)}`);
    },
    card(opts) {
      if (silent) return;
      write(formatCard({ colors: useColor, stream, ...opts }));
    },
    table(headers, rows, opts = {}) {
      if (silent) return;
      write(formatTable(headers, rows, { colors: useColor, stream, ...opts }));
    },
    codeFrame(errOrInfo, opts = {}) {
      const res = formatCodeFrame(errOrInfo, { colors: useColor, stream: errStream, ...opts });
      if (!silent) {
        errStream.write(`\n${res.formatted}\n\n`);
      }
      return res;
    },
  };
}
