import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { generateLlmsTxt } from '../../scripts/generate-llms-txt.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '../..');
const DIR_LINK_TYPE = process.platform === 'win32' ? 'junction' : 'dir';

const tempDirs = [];
function makeTempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

after(() => {
  for (const dir of tempDirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 });
    } catch {}
  }
});

describe('llms.txt Generator Hardening (L-6)', () => {
  it('L-6: validates symlinked parent/leaf/file prefixes BEFORE mkdirSync and normalizes CRLF/CR to LF', () => {
    const base = makeTempDir('l6-llms-');
    const fakeRoot = path.join(base, 'repo');
    fs.mkdirSync(path.join(fakeRoot, 'docs'), { recursive: true });
    fs.mkdirSync(path.join(fakeRoot, 'packages', 'core'), { recursive: true });
    fs.writeFileSync(path.join(fakeRoot, 'package.json'), JSON.stringify({ name: 'test', version: '1.2.3' }) + '\n', 'utf8');
    // Write markdown sources with mixed CRLF and standalone CR line endings
    fs.writeFileSync(
      path.join(fakeRoot, 'docs', 'GETTING_STARTED.md'),
      '# Getting Started\r\nLine 2\rLine 3\r\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(fakeRoot, 'packages', 'core', 'AGENTS.md'),
      '# Core Manual\r\nSignals\r\n',
      'utf8',
    );

    // 1. Normal nested output directory creation + CRLF/CR -> LF normalization
    const normalOut = path.join(base, 'out-nested', 'demo');
    const res = generateLlmsTxt({ rootDir: fakeRoot, outDir: normalOut, silent: true });
    const fullContent = fs.readFileSync(res.llmsFullPath, 'utf8');
    assert.equal(fullContent.includes('\r'), false, 'llms-full.txt must normalize CRLF/CR to LF');
    assert.ok(fullContent.includes('# Getting Started\nLine 2\nLine 3'));
    assert.ok(fullContent.includes('# Core Manual\nSignals'));

    // 2. Symlinked parent directory MUST be rejected BEFORE mkdirSync creates any child dir inside target
    const outsideTarget = path.join(base, 'outside-target');
    fs.mkdirSync(outsideTarget, { recursive: true });
    const symParent = path.join(base, 'sym-parent');
    fs.symlinkSync(outsideTarget, symParent, DIR_LINK_TYPE);
    const nestedThroughSym = path.join(symParent, 'must-not-be-created');
    assert.throws(
      () => generateLlmsTxt({ rootDir: fakeRoot, outDir: nestedThroughSym, silent: true }),
      /Refusing to write llms\.txt output through symlinked path/i,
    );
    assert.equal(
      fs.existsSync(path.join(outsideTarget, 'must-not-be-created')),
      false,
      'mkdirSync must NEVER run before symlink prefix validation rejects symlinked parent',
    );

    // 3. Symlinked leaf outDir MUST be rejected
    assert.throws(
      () => generateLlmsTxt({ rootDir: fakeRoot, outDir: symParent, silent: true }),
      /Refusing to write llms\.txt output through symlinked path/i,
    );

    // 4. Symlinked target file (`llms.txt`) MUST be rejected without overwriting target
    const fileVictim = path.join(base, 'victim.txt');
    fs.writeFileSync(fileVictim, 'KEEP_INTACT', 'utf8');
    const fileOutDir = path.join(base, 'file-out');
    fs.mkdirSync(fileOutDir, { recursive: true });
    let fileSymCreated = false;
    try {
      fs.symlinkSync(fileVictim, path.join(fileOutDir, 'llms.txt'), 'file');
      fileSymCreated = true;
    } catch {}
    if (fileSymCreated) {
      assert.throws(
        () => generateLlmsTxt({ rootDir: fakeRoot, outDir: fileOutDir, silent: true }),
        /Refusing to write llms\.txt output through symlinked path/i,
      );
      assert.equal(fs.readFileSync(fileVictim, 'utf8'), 'KEEP_INTACT');
    }

    // 5. Real repo generation into temp dir matches apps/demo/llms*.txt with zero CR characters
    const repoOut = path.join(base, 'repo-check');
    const repoRes = generateLlmsTxt({ rootDir: REPO_ROOT, outDir: repoOut, silent: true });
    const genLlms = fs.readFileSync(repoRes.llmsPath, 'utf8');
    const genFull = fs.readFileSync(repoRes.llmsFullPath, 'utf8');
    assert.equal(genLlms.includes('\r'), false);
    assert.equal(genFull.includes('\r'), false);
    assert.equal(genLlms, fs.readFileSync(path.join(REPO_ROOT, 'apps', 'demo', 'llms.txt'), 'utf8'));
    assert.equal(genFull, fs.readFileSync(path.join(REPO_ROOT, 'apps', 'demo', 'llms-full.txt'), 'utf8'));
  });
});
