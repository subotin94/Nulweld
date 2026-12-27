import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import {
  GLYPHS,
  stripAnsi,
  visibleLength,
  truncateVisible,
  supportsColor,
  formatCard,
  formatTable,
  formatRailStart,
  formatRailStep,
  formatRailLine,
  formatRailEnd,
  createSpinner,
  parseErrorLocation,
  formatCodeFrame,
  createProjectPrefixer,
  createCliLogger,
} from '../../packages/cli/lib/terminal.mjs';
import { shouldShowBackendLogLine } from '../../packages/cli/nulweld.mjs';
import { Logger } from '../../packages/server/logger.js';

describe('Zero-Dep Vite/Clack Terminal UI (`packages/cli/lib/terminal.mjs`)', () => {
  it('strips ANSI/OSC-8 escapes cleanly and computes exact visible widths', () => {
    const styled = '\x1b[36m\x1b[1mhello\x1b[0m \x1b]8;;http://127.0.0.1:4200\x07link\x1b]8;;\x07';
    assert.equal(stripAnsi(styled), 'hello link');
    assert.equal(visibleLength(styled), 10);
    assert.equal(supportsColor({ colors: true }), true);
    assert.equal(supportsColor({ colors: false }), false);
  });

  it('renders aligned rounded cards, minimal tables, and Clack step rails', () => {
    const card = formatCard({
      title: 'NULWELD v0.1.0',
      subtitle: 'dev',
      colors: false,
      lines: ['', '  ▸ demo  http://127.0.0.1:4200/', ''],
    });
    const cardLines = card.split('\n');
    assert.ok(cardLines[0].includes('╭─ ◆ NULWELD v0.1.0 · dev'));
    assert.ok(cardLines[cardLines.length - 1].includes('╰'));
    // All lines inside a card share identical visible width
    const widths = cardLines.map((l) => visibleLength(l));
    assert.equal(new Set(widths).size, 1, `Card borders misaligned: ${widths.join(', ')}`);

    const table = formatTable(
      ['Asset', 'Size'],
      [
        ['app.js', '4.2 kB'],
        ['styles.css', '12.5 kB'],
      ],
      { colors: false, align: ['left', 'right'] },
    );
    assert.ok(table.includes('Asset'));
    assert.ok(table.includes('app.js'));
    assert.ok(table.includes('12.5 kB'));

    const rail = [
      formatRailStart('Setup', 'v0.1.0', { colors: false }),
      formatRailStep('Preset', 'fullstack', { colors: false }),
      formatRailLine('created files', { colors: false }),
      formatRailEnd('Done', { colors: false }),
    ].join('\n');
    assert.ok(rail.includes(GLYPHS.railStart));
    assert.ok(rail.includes(GLYPHS.step));
    assert.ok(rail.includes(GLYPHS.railEnd));
  });

  it('parses compiler error locations and renders build-style code frames with caret pointers', () => {
    const src = [
      'export function Broken() {',
      '  const x = 1;',
      '  return <div>{unclosed</div>;',
      '}',
    ].join('\n');

    const err = new Error('Unexpected token at line 3, col 16');
    const loc = parseErrorLocation(err, 'apps/demo/app.tsx');
    assert.equal(loc.line, 3);
    assert.equal(loc.column, 16);
    assert.equal(loc.kind, 'TSX Compile Error');

    const { formatted, structured } = formatCodeFrame(err, {
      filePath: 'apps/demo/app.tsx',
      displayPath: 'apps/demo/app.tsx',
      source: src,
      project: 'demo',
      colors: false,
    });
    assert.ok(formatted.includes('TSX Compile Error'));
    assert.ok(formatted.includes('apps/demo/app.tsx:3:16'));
    assert.ok(formatted.includes('>'));
    assert.ok(formatted.includes('^'));
    assert.equal(structured.line, 3);
    assert.equal(structured.column, 16);
    assert.equal(structured.project, 'demo');
    assert.ok(structured.frame.some((f) => f.line === 3 && f.active === true));
  });

  it('buffers partial chunks cleanly in createProjectPrefixer and degrades spinners in non-TTY', async () => {
    const prefixer = createProjectPrefixer({ colors: false });
    const input = new PassThrough();
    const outChunks = [];
    const target = { write: (s) => outChunks.push(s) };

    const detach = prefixer.pipeStream('erp-api', input, { targetStream: target });
    input.write('first ');
    input.write('line\nsecond line\r\n');
    input.end();
    await new Promise((r) => setImmediate(r));
    detach();

    assert.equal(outChunks.length, 2);
    assert.ok(outChunks[0].includes('erp-api'));
    assert.ok(outChunks[0].includes('first line'));
    assert.ok(outChunks[1].includes('second line'));

    const spinOut = [];
    const spinner = createSpinner('Building…', {
      colors: false,
      stream: { isTTY: false, write: (s) => spinOut.push(s) },
    });
    spinner.start();
    spinner.succeed('Build complete');
    assert.equal(spinOut.length, 1);
    assert.ok(spinOut[0].includes(`${GLYPHS.ok} Build complete`));

    const logOut = [];
    const cliLog = createCliLogger({
      colors: false,
      verbose: false,
      stream: { write: (s) => logOut.push(s) },
      errStream: { write: (s) => logOut.push(s) },
    });
    cliLog.debug('hidden debug');
    assert.equal(logOut.length, 0);
    cliLog.setVerbose(true);
    cliLog.debug('shown debug', 'watch');
    assert.equal(logOut.length, 1);
    assert.ok(logOut[0].includes('shown debug'));
  });

  it('truncates overflowing styled lines cleanly in narrow TTY cards while keeping full lines in non-TTY', () => {
    const longStyled = '\x1b[36m\x1b]8;;http://127.0.0.1:4200\x07http://127.0.0.1:4200/very/long/path/that/exceeds/fifty/columns\x1b]8;;\x07\x1b[0m';
    const truncated = truncateVisible(longStyled, 24);
    assert.equal(visibleLength(truncated), 24);
    assert.ok(truncated.endsWith('…'));
    assert.ok(truncated.includes('\x1b]8;;\x07'));
    assert.ok(truncated.includes('\x1b[0m'));

    const narrowStream = { isTTY: true, columns: 56 };
    const narrowCard = formatCard({
      title: 'NULWELD v0.1.0',
      subtitle: 'dev',
      colors: true,
      stream: narrowStream,
      lines: [
        '',
        '  Shortcuts   r reload · s restart · o open · g graph · v verbose · h help · q quit',
        `  ${longStyled}`,
        '',
      ],
    });
    const narrowLines = narrowCard.split('\n');
    const narrowWidths = narrowLines.map((l) => visibleLength(l));
    assert.equal(new Set(narrowWidths).size, 1, `Narrow card borders misaligned: ${narrowWidths.join(', ')}`);
    assert.ok(narrowWidths[0] <= 56);

    // Non-TTY expands cleanly without cutting off long paths
    const longPath = '/workspace/very/deep/directory/structure/apps/erp-api/migrations/20261226_create_orders_table.ts';
    const pipeCard = formatCard({
      title: 'NULWELD v0.1.0',
      subtitle: 'db:generate',
      colors: false,
      stream: { isTTY: false },
      lines: ['', `  File  ${longPath}`, ''],
    });
    assert.ok(pipeCard.includes(longPath));
    const pipeWidths = pipeCard.split('\n').map((l) => visibleLength(l));
    assert.equal(new Set(pipeWidths).size, 1);
  });

  it('prefers imported file locations over fallbackFile, preserves POSIX file:/// paths, sanitizes source ESC, and parses backend stderr', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nulweld-frame-'));
    try {
      const entryFile = path.join(tmpDir, 'styles.scss');
      const partialFile = path.join(tmpDir, '_tokens.scss');
      fs.writeFileSync(entryFile, "@use './tokens';\nbody { color: tokens.$accent; }\n", 'utf8');
      fs.writeFileSync(partialFile, '$ok: 1px;\n$broken: \x1b[31mred\x1b[0m;\n', 'utf8');

      // 1. Imported partial location wins over fallbackFile (`styles.scss`)
      const scssErr = new SyntaxError(`Unexpected '}' in ${partialFile}:2:10`);
      const frameRes = formatCodeFrame(scssErr, {
        filePath: entryFile,
        displayPath: 'styles.scss',
        rootDir: tmpDir,
        colors: false,
      });
      assert.equal(frameRes.structured.file, '_tokens.scss');
      assert.equal(frameRes.structured.line, 2);
      assert.ok(frameRes.formatted.includes('_tokens.scss:2:10'));
      assert.ok(frameRes.formatted.includes('$broken: red;'));
      assert.equal(frameRes.formatted.includes('\x1b['), false, 'raw ESC in source must be sanitized');

      // 2. POSIX and Windows file:/// URLs both normalize accurately
      const posixLoc = parseErrorLocation(new Error('SyntaxError: bad\n    at file:///home/dev/app/index.tsx:14:3'));
      assert.equal(posixLoc.file, '/home/dev/app/index.tsx');
      assert.equal(posixLoc.line, 14);
      assert.equal(posixLoc.column, 3);

      const winLoc = parseErrorLocation(new Error('SyntaxError: bad\n    at file:///C:/dev/app/index.tsx:9:7'));
      assert.equal(winLoc.file, 'C:/dev/app/index.tsx');
      assert.equal(winLoc.line, 9);
      assert.equal(winLoc.column, 7);

      // 3. Multi-line backend crash stderr extracts actual SyntaxError headline & detail excerpt
      const stderrDump = [
        '(node:999) ExperimentalWarning: stripTypeScriptTypes is an experimental feature',
        'Error: Missing required JWT_SECRET in production',
        '    at resolveJwtSecret (apps/erp-api/app.module.ts)',
      ].join('\n');
      const crashFrame = formatCodeFrame(
        Object.assign(new Error(stderrDump), { kind: 'Backend Restart Error' }),
        { filePath: entryFile, displayPath: 'apps/erp-api/main.ts', colors: false },
      );
      assert.equal(crashFrame.structured.kind, 'Backend Restart Error');
      assert.equal(crashFrame.structured.message, 'Error: Missing required JWT_SECRET in production');
      assert.ok(crashFrame.structured.detail?.includes('resolveJwtSecret'));
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('filters colored ANSI DBG/SQL backend log lines accurately without dropping INF lines mentioning SQL', () => {
    const captured = [];
    const srvLog = new Logger({
      context: 'ORM',
      format: 'pretty',
      colors: true,
      level: 'debug',
      slowSqlMs: 50,
      write: (l) => captured.push(l),
    });

    srvLog.debug('Cache miss for orders');
    srvLog.sql('SELECT * FROM orders', { durationMs: 2 });
    srvLog.sql('SELECT * FROM orders', { durationMs: 120 });
    srvLog.info('Executed SQL migration 001');
    srvLog.error('SQL connection reset');

    const [dbgLine, fastSqlLine, slowSqlLine, infSqlLine, errSqlLine] = captured;
    assert.equal(shouldShowBackendLogLine(dbgLine, { verbose: false }), false);
    assert.equal(shouldShowBackendLogLine(fastSqlLine, { verbose: false }), false);
    assert.equal(shouldShowBackendLogLine(slowSqlLine, { verbose: false }), true);
    assert.equal(shouldShowBackendLogLine(infSqlLine, { verbose: false }), true);
    assert.equal(shouldShowBackendLogLine(errSqlLine, { verbose: false }), true);

    assert.equal(shouldShowBackendLogLine(dbgLine, { verbose: true }), true);
    assert.equal(shouldShowBackendLogLine(fastSqlLine, { verbose: true }), true);
  });

  it('refuses to read source snippets outside rootDir or across symlink escapes in formatCodeFrame()', () => {
    const outer = fs.mkdtempSync(path.join(os.tmpdir(), 'nulweld-frame-guard-'));
    try {
      const rootDir = path.join(outer, 'workspace');
      const outsideDir = path.join(outer, 'outside');
      fs.mkdirSync(rootDir, { recursive: true });
      fs.mkdirSync(outsideDir, { recursive: true });

      const secretFile = path.join(outsideDir, 'secret.ts');
      fs.writeFileSync(secretFile, 'export const SUPER_SECRET_TOKEN = "DO_NOT_LEAK";\n', 'utf8');
      const insideFile = path.join(rootDir, 'app.ts');
      fs.writeFileSync(insideFile, 'export const ok = 1;\n', 'utf8');

      // Direct absolute path outside rootDir mentioned in error message must NOT be read
      const directErr = new Error(`SyntaxError in ${secretFile}:1:1`);
      const directFrame = formatCodeFrame(directErr, {
        filePath: insideFile,
        rootDir,
        colors: false,
      });
      assert.equal(directFrame.structured.frame.length, 0);
      assert.equal(directFrame.formatted.includes('DO_NOT_LEAK'), false);

      // Relative traversal outside rootDir must NOT be read
      const relErr = new Error('SyntaxError in ../outside/secret.ts:1:1');
      const relFrame = formatCodeFrame(relErr, {
        filePath: insideFile,
        rootDir,
        colors: false,
      });
      assert.equal(relFrame.structured.frame.length, 0);
      assert.equal(relFrame.formatted.includes('DO_NOT_LEAK'), false);

      // Symlink / junction directory escaping rootDir must NOT be read
      const linkType = process.platform === 'win32' ? 'junction' : 'dir';
      fs.symlinkSync(outsideDir, path.join(rootDir, 'linked-outside'), linkType);
      const symErr = new Error(`SyntaxError in ${path.join(rootDir, 'linked-outside', 'secret.ts')}:1:1`);
      const symFrame = formatCodeFrame(symErr, {
        filePath: insideFile,
        rootDir,
        colors: false,
      });
      assert.equal(symFrame.structured.frame.length, 0);
      assert.equal(symFrame.formatted.includes('DO_NOT_LEAK'), false);
    } finally {
      fs.rmSync(outer, { recursive: true, force: true });
    }
  });
});

describe('Upgraded Vite-Style `@nulweld/server` Logger', () => {
  it('renders foreground glyph badges, colorized key=value metadata, banners, and safe redaction', () => {
    const lines = [];
    const logger = new Logger({
      context: 'Orders',
      format: 'pretty',
      colors: true,
      level: 'debug',
      write: (line) => lines.push(line),
    });

    logger.info('Created order', { id: 'ord_1', total: 42, secret: 'top-secret' });
    logger.http({ method: 'GET', path: '/api/orders', status: 200, durationMs: 4.5, bytes: 2048 });
    logger.banner('ERP API Ready', [
      { label: 'API Base', value: 'http://127.0.0.1:3000/api', accent: 'cyan' },
      { label: 'Health', value: 'http://127.0.0.1:3000/health/ready', accent: 'green' },
    ]);

    const plain0 = stripAnsi(lines[0]);
    assert.ok(plain0.includes('● INF'));
    assert.ok(plain0.includes('[Orders]'));
    assert.ok(plain0.includes('id=ord_1'));
    assert.ok(plain0.includes('total=42'));
    assert.ok(plain0.includes('secret=[REDACTED]'));
    assert.ok(!plain0.includes('top-secret'));

    const plain1 = stripAnsi(lines[1]);
    assert.ok(plain1.includes('GET'));
    assert.ok(plain1.includes('/api/orders'));
    assert.ok(plain1.includes('200'));
    assert.ok(plain1.includes('2.0kB'));

    const plain2 = stripAnsi(lines[2]);
    assert.ok(plain2.includes('╭─ ◆ ERP API Ready'));
    assert.ok(plain2.includes('http://127.0.0.1:3000/api'));
    assert.ok(plain2.includes('╰'));

    // Production JSON mode emits banner cleanly as structured JSON and rejects prototype-pollution keys
    const jsonLines = [];
    const prod = new Logger({ context: 'Orders', format: 'json', write: (l) => jsonLines.push(l) });
    prod.banner('ERP API Ready', [
      ['API Base', 'http://127.0.0.1:3000/api'],
      ['__proto__', 'polluted'],
      ['constructor', 'bad'],
      ['prototype', 'bad'],
    ]);
    const parsed = JSON.parse(jsonLines[0]);
    assert.equal(parsed.msg, 'ERP API Ready');
    assert.equal(parsed['API Base'], 'http://127.0.0.1:3000/api');
    assert.equal(Object.prototype.hasOwnProperty.call(parsed, '__proto__'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(parsed, 'constructor'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(parsed, 'prototype'), false);
  });
});
