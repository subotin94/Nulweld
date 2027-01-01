/**
 * Consumer AI & Agent Support Generator (`packages/cli/lib/ai.mjs`).
 *
 * Scaffolds and synchronizes version-matched multi-agent context across every
 * major AI coding agent (`AGENTS.md` + `.agents/` + `.mcp.json` for Antigravity
 * & Codex, `CLAUDE.md` + `.mcp.json` for Claude Code, `.cursor/rules/nulweld.mdc`
 * + `.cursor/mcp.json` for Cursor, and `.github/copilot-instructions.md` +
 * `.vscode/mcp.json` for VS Code / GitHub Copilot) so agents write idiomatic
 * Nulweld code instead of hallucinating React/NestJS/TypeORM APIs.
 *
 * Zero external dependencies.
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { loadWorkspace } from './workspace.mjs';
import { cloneSafeJsonValue, findWorkspaceRoot, isPathInside, toPosix, validateSafeDiskPath } from './utils.mjs';
import {
  GLYPHS,
  createStyler,
  formatCard,
  getNulweldVersion,
} from './terminal.mjs';

export const VALID_AI_TARGETS = Object.freeze([
  'universal',
  'claude',
  'cursor',
  'copilot',
]);

const AI_TARGET_ALIASES = Object.freeze(
  Object.assign(Object.create(null), {
    universal: 'universal',
    agents: 'universal',
    antigravity: 'universal',
    codex: 'universal',
    claude: 'claude',
    'claude-code': 'claude',
    cursor: 'cursor',
    copilot: 'copilot',
    vscode: 'copilot',
    'github-copilot': 'copilot',
  }),
);

/**
 * Normalizes `--agents` / `agents` / `targets` input into a deduplicated,
 * canonically ordered array of target identifiers (`universal`, `claude`,
 * `cursor`, `copilot`). Defaults to all targets when omitted or `'all'`.
 */
export function normalizeAiTargets(raw) {
  if (raw === undefined || raw === null) {
    return [...VALID_AI_TARGETS];
  }
  if (typeof raw === 'boolean') {
    throw new Error(
      `Invalid --agents value: expected "all" or a comma-separated list of ${VALID_AI_TARGETS.join(', ')} (aliases: antigravity, codex, claude-code, vscode, github-copilot).`,
    );
  }
  const tokens = Array.isArray(raw)
    ? raw.flatMap((item) => String(item ?? '').split(','))
    : typeof raw === 'string'
      ? raw.split(',')
      : null;

  if (!tokens) {
    throw new Error(
      `Invalid --agents value "${String(raw)}": expected "all" or a list of ${VALID_AI_TARGETS.join(', ')}.`,
    );
  }

  const cleaned = tokens.map((s) => s.trim().toLowerCase()).filter(Boolean);
  if (cleaned.length === 0) {
    throw new Error(
      `Empty --agents value: expected "all" or one or more of ${VALID_AI_TARGETS.join(', ')}.`,
    );
  }

  const chosen = new Set();
  for (const token of cleaned) {
    if (token === 'all') {
      for (const t of VALID_AI_TARGETS) chosen.add(t);
      continue;
    }
    const mapped = AI_TARGET_ALIASES[token];
    if (!mapped) {
      throw new Error(
        `Unknown AI agent target "${token}". Supported targets: all, ${VALID_AI_TARGETS.join(', ')} (aliases: antigravity, codex, claude-code, vscode, github-copilot).`,
      );
    }
    chosen.add(mapped);
  }

  return VALID_AI_TARGETS.filter((t) => chosen.has(t));
}

function assertSafeTarget(rootDir, relPosix) {
  const segments = relPosix.split('/').filter(Boolean);
  if (
    segments.length === 0 ||
    segments.some((s) => s === '.' || s === '..' || s.includes('\\') || s.includes('\0'))
  ) {
    throw new Error(`Refusing unsafe AI scaffold destination path "${relPosix}".`);
  }
  const diskPath = path.join(rootDir, ...segments);
  let cur = rootDir;
  for (const seg of segments) {
    cur = path.join(cur, seg);
    let st = null;
    try {
      st = fs.lstatSync(cur);
    } catch {}
    if (st && st.isSymbolicLink()) {
      throw new Error(`Refusing to write AI scaffold file through symlinked path "${relPosix}".`);
    }
  }
  if (!validateSafeDiskPath(rootDir, diskPath)) {
    throw new Error(`Refusing AI scaffold path escaping workspace root: "${relPosix}".`);
  }
  return diskPath;
}

const MCP_SERVER_STDIO_ENTRY = Object.freeze({
  command: 'nulweld',
  args: Object.freeze(['mcp']),
});

const VSCODE_MCP_SERVER_ENTRY = Object.freeze({
  type: 'stdio',
  command: 'nulweld',
  args: Object.freeze(['mcp']),
});

const ANTIGRAVITY_ZERO_DEP_HOOK_KEY = 'nulweld-zero-dep-guard';
const ANTIGRAVITY_ZERO_DEP_HOOK_ENTRY = Object.freeze({
  PreToolUse: Object.freeze([
    Object.freeze({
      matcher: 'run_command',
      hooks: Object.freeze([
        Object.freeze({
          type: 'command',
          command: 'node ./hooks/guard-zero-deps.mjs',
          timeout: 5,
        }),
      ]),
    }),
  ]),
});

const CLAUDE_ZERO_DEP_HOOK_COMMAND = 'node ./.claude/hooks/guard-zero-deps.mjs';
const CLAUDE_ZERO_DEP_HOOK_ITEM = Object.freeze({
  type: 'command',
  command: CLAUDE_ZERO_DEP_HOOK_COMMAND,
  timeout: 5,
});
const CLAUDE_ZERO_DEP_PRE_TOOL_ENTRY = Object.freeze({
  matcher: 'Bash',
  hooks: Object.freeze([CLAUDE_ZERO_DEP_HOOK_ITEM]),
});

const MCP_REGISTRY_SPECS = Object.freeze(
  Object.assign(Object.create(null), {
    '.mcp.json': Object.freeze({ containerKey: 'mcpServers', serverKey: 'nulweld', desiredEntry: MCP_SERVER_STDIO_ENTRY }),
    '.cursor/mcp.json': Object.freeze({ containerKey: 'mcpServers', serverKey: 'nulweld', desiredEntry: MCP_SERVER_STDIO_ENTRY }),
    '.vscode/mcp.json': Object.freeze({ containerKey: 'servers', serverKey: 'nulweld', desiredEntry: VSCODE_MCP_SERVER_ENTRY }),
  }),
);

function deepEqualJson(a, b) {
  if (Object.is(a, b)) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!deepEqualJson(a[i], b[i])) return false;
    }
    return true;
  }
  if (typeof a === 'object') {
    const keysA = Object.keys(a);
    const keysB = Object.keys(b);
    if (keysA.length !== keysB.length) return false;
    for (const k of keysA) {
      if (!Object.hasOwn(b, k) || !deepEqualJson(a[k], b[k])) return false;
    }
    return true;
  }
  return false;
}

function parseExistingJsonObject(rawText, relPosix) {
  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch (err) {
    throw new Error(
      `Refusing to overwrite malformed JSON in "${relPosix}" (${err.message}). Fix the file's JSON syntax before running "nulweld ai".`,
    );
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Refusing to overwrite "${relPosix}": expected a top-level JSON object.`);
  }
  return cloneSafeJsonValue(parsed);
}

function mergeMcpRegistryFile(existingRaw, relPosix, spec, force) {
  const safeRoot = parseExistingJsonObject(existingRaw, relPosix);
  const { containerKey, serverKey, desiredEntry } = spec;

  if (Object.hasOwn(safeRoot, containerKey)) {
    const existingContainer = safeRoot[containerKey];
    if (!existingContainer || typeof existingContainer !== 'object' || Array.isArray(existingContainer)) {
      throw new Error(
        `Refusing to overwrite "${relPosix}": expected "${containerKey}" to be a JSON object.`,
      );
    }
  } else {
    safeRoot[containerKey] = {};
  }

  const container = safeRoot[containerKey];
  const hasEntry = Object.hasOwn(container, serverKey);

  if (!hasEntry) {
    container[serverKey] = cloneSafeJsonValue(desiredEntry);
    return {
      action: 'write',
      content: JSON.stringify(safeRoot, null, 2) + '\n',
      configured: true,
    };
  }

  const existingEntry = container[serverKey];
  if (deepEqualJson(existingEntry, desiredEntry)) {
    return {
      action: 'skip',
      content: null,
      configured: true,
    };
  }

  if (!force) {
    const isConfiguredObject =
      Boolean(existingEntry && typeof existingEntry === 'object' && !Array.isArray(existingEntry));
    return {
      action: 'skip',
      content: null,
      configured: isConfiguredObject,
    };
  }

  container[serverKey] = cloneSafeJsonValue(desiredEntry);
  return {
    action: 'write',
    content: JSON.stringify(safeRoot, null, 2) + '\n',
    configured: true,
  };
}

function mergeAntigravityHooksFile(existingRaw, relPosix, force) {
  const safeRoot = parseExistingJsonObject(existingRaw, relPosix);
  const desired = cloneSafeJsonValue(ANTIGRAVITY_ZERO_DEP_HOOK_ENTRY);
  const hasEntry = Object.hasOwn(safeRoot, ANTIGRAVITY_ZERO_DEP_HOOK_KEY);

  if (!hasEntry) {
    safeRoot[ANTIGRAVITY_ZERO_DEP_HOOK_KEY] = desired;
    return { action: 'write', content: JSON.stringify(safeRoot, null, 2) + '\n' };
  }
  if (deepEqualJson(safeRoot[ANTIGRAVITY_ZERO_DEP_HOOK_KEY], desired) || !force) {
    return { action: 'skip', content: null };
  }
  safeRoot[ANTIGRAVITY_ZERO_DEP_HOOK_KEY] = desired;
  return { action: 'write', content: JSON.stringify(safeRoot, null, 2) + '\n' };
}

function isZeroDepHookObject(hookObj) {
  return Boolean(
    hookObj &&
      typeof hookObj === 'object' &&
      !Array.isArray(hookObj) &&
      typeof hookObj.command === 'string' &&
      hookObj.command.includes('guard-zero-deps.mjs'),
  );
}

function mergeClaudeSettingsFile(existingRaw, relPosix, force) {
  const safeRoot = parseExistingJsonObject(existingRaw, relPosix);
  if (Object.hasOwn(safeRoot, 'hooks')) {
    if (!safeRoot.hooks || typeof safeRoot.hooks !== 'object' || Array.isArray(safeRoot.hooks)) {
      throw new Error(`Refusing to overwrite "${relPosix}": expected "hooks" to be a JSON object.`);
    }
  } else {
    safeRoot.hooks = {};
  }

  if (Object.hasOwn(safeRoot.hooks, 'PreToolUse')) {
    if (!Array.isArray(safeRoot.hooks.PreToolUse)) {
      throw new Error(`Refusing to overwrite "${relPosix}": expected "hooks.PreToolUse" to be a JSON array.`);
    }
  } else {
    safeRoot.hooks.PreToolUse = [];
  }

  const preToolUse = safeRoot.hooks.PreToolUse;
  const desiredHook = cloneSafeJsonValue(CLAUDE_ZERO_DEP_HOOK_ITEM);
  const desiredEntry = cloneSafeJsonValue(CLAUDE_ZERO_DEP_PRE_TOOL_ENTRY);

  let foundEntryIdx = -1;
  let foundHookIdx = -1;
  for (let i = 0; i < preToolUse.length; i++) {
    const entry = preToolUse[i];
    if (!entry || typeof entry !== 'object' || Array.isArray(entry) || !Array.isArray(entry.hooks)) {
      continue;
    }
    const hIdx = entry.hooks.findIndex((h) => isZeroDepHookObject(h));
    if (hIdx !== -1) {
      foundEntryIdx = i;
      foundHookIdx = hIdx;
      break;
    }
  }

  if (foundEntryIdx === -1) {
    preToolUse.push(desiredEntry);
    return { action: 'write', content: JSON.stringify(safeRoot, null, 2) + '\n' };
  }

  const existingEntry = preToolUse[foundEntryIdx];
  const existingHook = existingEntry.hooks[foundHookIdx];
  const isUpToDate = existingEntry.matcher === 'Bash' && deepEqualJson(existingHook, desiredHook);
  if (isUpToDate || !force) {
    return { action: 'skip', content: null };
  }

  if (existingEntry.matcher !== 'Bash' && existingEntry.hooks.length > 1) {
    existingEntry.hooks.splice(foundHookIdx, 1);
    preToolUse.push(desiredEntry);
  } else {
    existingEntry.hooks[foundHookIdx] = desiredHook;
    if (existingEntry.hooks.length === 1) {
      existingEntry.matcher = 'Bash';
    }
  }
  return { action: 'write', content: JSON.stringify(safeRoot, null, 2) + '\n' };
}

function writeFileAtomic(rootDir, relPosix, diskPath, content) {
  assertSafeTarget(rootDir, relPosix);
  const dirName = path.dirname(diskPath);
  fs.mkdirSync(dirName, { recursive: true });
  const tmpName = `.${path.basename(diskPath)}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  const tmpPath = path.join(dirName, tmpName);
  try {
    fs.writeFileSync(tmpPath, content, { encoding: 'utf8', flag: 'wx' });
    assertSafeTarget(rootDir, relPosix);
    fs.renameSync(tmpPath, diskPath);
  } catch (err) {
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {}
    throw err;
  }
}

function buildZeroDepGuardScript() {
  return `#!/usr/bin/env node
import fs from 'node:fs';

const BLOCK_REASON =
  'Strict zero-dependency mode is enabled. Use built-in @nulweld/* APIs or "nulweld add <source> --as <specifier>" instead of npm install/npx.';

const ENV_ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;
const ENV_VALUE_FLAGS = new Set(['-u', '--unset', '-C', '--chdir']);
const SUDO_VALUE_FLAGS = new Set(['-u', '-g', '-C', '-h', '-p', '-r', '-t', '-U']);
const PM_VALUE_FLAGS = new Set([
  '-C',
  '-w',
  '-F',
  '-L',
  '--prefix',
  '--cwd',
  '--dir',
  '--config',
  '--userconfig',
  '--globalconfig',
  '--registry',
  '--cache',
  '--workspace',
  '--filter',
  '--loglevel',
  '--location',
  '--omit',
  '--include',
  '--tag',
  '--os',
  '--cpu',
  '--libc',
  '--scope',
  '--before',
  '--fetch-retries',
  '--fetch-timeout',
  '--maxsockets',
  '--proxy',
  '--https-proxy',
  '--noproxy',
  '--cafile',
  '--cert',
  '--key',
  '--otp',
  '--script-shell',
  '--shell',
  '--store-dir',
  '--virtual-store-dir',
  '--modules-dir',
  '--lockfile-dir',
  '--config-dir',
  '--env-file',
]);
const PM_BOOL_FLAGS = new Set([
  '-v',
  '--version',
  '-h',
  '--help',
  '-g',
  '--global',
  '-s',
  '--silent',
  '-d',
  '-dd',
  '-ddd',
  '-q',
  '--quiet',
  '--verbose',
  '--json',
  '--no-audit',
  '--no-fund',
  '--no-save',
  '--save',
  '--save-dev',
  '-D',
  '--save-prod',
  '-P',
  '--save-optional',
  '-O',
  '--save-exact',
  '-E',
  '--offline',
  '--prefer-offline',
  '--prefer-online',
  '--ignore-scripts',
  '--workspaces',
  '--ws',
  '--if-present',
]);
const BLOCKED_SUBCOMMANDS = new Set([
  'i',
  'install',
  'ins',
  'ci',
  'clean-install',
  'install-clean',
  'ic',
  'cit',
  'install-ci-test',
  'add',
  'dlx',
  'x',
  'exec',
  'create',
  'it',
  'i-t',
  'install-test',
  'update',
  'up',
  'upgrade',
  'link',
  'rb',
  'rebuild',
]);
const KNOWN_SAFE_SUBCOMMANDS = new Set([
  'run',
  'run-script',
  'test',
  't',
  'tst',
  'start',
  'stop',
  'restart',
  'version',
  'help',
  'ls',
  'list',
  'll',
  'la',
  'view',
  'info',
  'show',
  'v',
  'why',
  'explain',
  'outdated',
  'pack',
  'publish',
  'whoami',
  'ping',
  'doctor',
  'config',
  'get',
  'set',
  'root',
  'bin',
  'prefix',
  'bugs',
  'docs',
  'home',
  'repo',
  'search',
  's',
  'se',
  'find',
  'login',
  'logout',
  'token',
  'profile',
  'access',
  'owner',
  'team',
  'org',
  'dist-tag',
  'deprecate',
  'unpublish',
  'diff',
  'fund',
  'pkg',
  'query',
  'sbom',
  'prune',
  'dedupe',
  'ddp',
  'uninstall',
  'un',
  'remove',
  'rm',
  'r',
  'unlink',
  'cache',
  'build',
  'dev',
  'lint',
]);
const POSIX_SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh']);
const SHELL_LEADING_KEYWORDS = new Set(['!', 'if', 'then', 'else', 'elif', 'do']);
const REDIR_OP_ONLY_RE = /^(?:(?:\\d+)?(?:<>|<<<|<<-?|>>|[<>]&|[<>])|&>>?)$/;
const REDIR_ATTACHED_RE = /^(?:(?:\\d+)?(?:<>|<<<|<<-?|>>|[<>]&|[<>])|&>>?).+$/;
const TIME_VALUE_FLAGS = new Set(['-f', '--format', '-o', '--output']);
const NICE_VALUE_FLAGS = new Set(['-n', '--adjustment']);
const TIMEOUT_VALUE_FLAGS = new Set(['-k', '--kill-after', '-s', '--signal']);
const PWSH_VALUE_FLAGS = new Set([
  '-executionpolicy',
  '-ep',
  '-windowstyle',
  '-w',
  '-inputformat',
  '-if',
  '-outputformat',
  '-of',
  '-workingdirectory',
  '-wd',
  '-configurationname',
  '-settingsfile',
  '-custompipename',
]);
const MAX_PARSE_DEPTH = 12;

function emit(obj) {
  process.stdout.write(JSON.stringify(obj) + '\\n');
}

function findMatchingParen(str, openIdx, depth = 0) {
  if (depth > MAX_PARSE_DEPTH) return -1;
  let parenDepth = 1;
  let pos = openIdx + 1;
  let quote = null;
  while (pos < str.length && parenDepth > 0) {
    const ch = str[pos];
    if (quote === "'") {
      if (ch === "'") quote = null;
      pos++;
      continue;
    }
    if (quote === '"') {
      if (ch === '\\\\' && pos + 1 < str.length) {
        pos += 2;
        continue;
      }
      if (ch === '$' && str[pos + 1] === '(') {
        const end = findMatchingParen(str, pos + 1, depth + 1);
        if (end === -1) return -1;
        pos = end + 1;
        continue;
      }
      if (ch === '"') quote = null;
      pos++;
      continue;
    }
    if (quote === '\`') {
      if (ch === '\\\\' && pos + 1 < str.length) {
        pos += 2;
        continue;
      }
      if (ch === '\`') quote = null;
      pos++;
      continue;
    }
    if (ch === '\\\\' && pos + 1 < str.length) {
      pos += 2;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '\`') {
      quote = ch;
      pos++;
      continue;
    }
    if (ch === '(') parenDepth++;
    else if (ch === ')') parenDepth--;
    pos++;
  }
  return parenDepth === 0 ? pos - 1 : -1;
}

function splitShellSegments(cmd, depth = 0) {
  if (depth > MAX_PARSE_DEPTH) {
    throw new Error('MAX_PARSE_DEPTH_EXCEEDED');
  }
  if (!cmd) return [];
  const segments = [];
  let cur = '';
  let quote = null;
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i];
    if (quote === "'") {
      cur += ch;
      if (ch === "'") quote = null;
      continue;
    }
    if (quote === '"') {
      if (ch === '\\\\' && i + 1 < cmd.length) {
        cur += ch + cmd[i + 1];
        i++;
        continue;
      }
      if (ch === '$' && cmd[i + 1] === '(') {
        const closeIdx = findMatchingParen(cmd, i + 1, depth + 1);
        const inner = closeIdx === -1 ? cmd.slice(i + 2) : cmd.slice(i + 2, closeIdx);
        for (const sub of splitShellSegments(inner, depth + 1)) {
          segments.push(sub);
        }
        if (closeIdx === -1) {
          cur += cmd.slice(i);
          break;
        }
        cur += cmd.slice(i, closeIdx + 1);
        i = closeIdx;
        continue;
      }
      if (ch === '\`') {
        let j = i + 1;
        let inner = '';
        while (j < cmd.length) {
          const c = cmd[j];
          if (c === '\\\\' && j + 1 < cmd.length) {
            const nxt = cmd[j + 1];
            if (nxt === '$' || nxt === '\`' || nxt === '"' || nxt === '\\\\') {
              inner += nxt;
            } else {
              inner += c + nxt;
            }
            j += 2;
            continue;
          }
          if (c === '\`') break;
          inner += c;
          j++;
        }
        for (const sub of splitShellSegments(inner, depth + 1)) {
          segments.push(sub);
        }
        if (j >= cmd.length) {
          cur += cmd.slice(i);
          break;
        }
        cur += cmd.slice(i, j + 1);
        i = j;
        continue;
      }
      cur += ch;
      if (ch === '"') quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === '\\\\' && i + 1 < cmd.length && (cmd[i + 1] === '\\n' || cmd[i + 1] === '\\r')) {
      if (cmd[i + 1] === '\\r' && cmd[i + 2] === '\\n') i += 2;
      else i++;
      continue;
    }
    if (ch === ';' || ch === '\\n' || ch === '\\r' || ch === '|' || ch === '(' || ch === ')' || ch === '{' || ch === '}' || ch === '\`') {
      if (cur.trim()) segments.push(cur.trim());
      cur = '';
      if (ch === '|' && cmd[i + 1] === '|') i++;
      continue;
    }
    if (ch === '&') {
      if (cmd[i + 1] === '&') {
        if (cur.trim()) segments.push(cur.trim());
        cur = '';
        i++;
        continue;
      }
      const prev = i > 0 ? cmd[i - 1] : '';
      const next = i + 1 < cmd.length ? cmd[i + 1] : '';
      if (cur.trim() && prev !== '>' && prev !== '<' && next !== '>') {
        segments.push(cur.trim());
        cur = '';
        continue;
      }
    }
    cur += ch;
  }
  if (cur.trim()) segments.push(cur.trim());
  return segments;
}

function tokenizeSegment(seg) {
  const tokens = [];
  let cur = '';
  let hasToken = false;
  let quote = null;
  let isWinPath = false;
  for (let i = 0; i < seg.length; i++) {
    const ch = seg[i];
    if (quote === "'") {
      if (ch === "'") quote = null;
      else cur += ch;
      continue;
    }
    if (quote === '"') {
      if (ch === '"') {
        quote = null;
      } else if (
        ch === '\\\\' &&
        i + 1 < seg.length &&
        (seg[i + 1] === '"' || seg[i + 1] === '\\\\' || seg[i + 1] === '$' || seg[i + 1] === '\`')
      ) {
        cur += seg[i + 1];
        i++;
      } else {
        cur += ch;
      }
      continue;
    }
    if (/\\s/.test(ch)) {
      if (hasToken) {
        tokens.push(cur);
        cur = '';
        hasToken = false;
        isWinPath = false;
      }
      continue;
    }
    if (!hasToken) {
      hasToken = true;
      const rest = seg.slice(i);
      isWinPath = /^(?:[a-zA-Z]:\\\\|\\.{1,2}\\\\|\\\\\\\\)/.test(rest);
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === '\\\\' && !isWinPath && i + 1 < seg.length) {
      cur += seg[i + 1];
      i++;
      continue;
    }
    cur += ch;
  }
  if (hasToken) tokens.push(cur);
  return tokens;
}

function normalizeBinName(token) {
  const base = token.split(/[\\\\/]/).pop() || token;
  return base.toLowerCase().replace(/\\.(?:cmd|exe|bat|ps1)$/i, '');
}

function isBlockedCommand(cmd, depth = 0) {
  if (depth > MAX_PARSE_DEPTH) return true;
  if (!cmd) return false;
  let segments;
  try {
    segments = splitShellSegments(cmd, depth);
  } catch (err) {
    if (err && err.message === 'MAX_PARSE_DEPTH_EXCEEDED') return true;
    throw err;
  }
  return segments.some((seg) => isBlockedSegment(tokenizeSegment(seg), depth));
}

function inspectShellRest(rest, depth) {
  if (depth >= MAX_PARSE_DEPTH) return true;
  if (!rest || rest.length === 0) return false;
  if (rest.length === 1) return isBlockedCommand(rest[0], depth + 1);
  if (isBlockedSegment(rest, depth + 1)) return true;
  if (rest[0] && /\\s/.test(rest[0]) && isBlockedCommand(rest[0], depth + 1)) return true;
  return false;
}

function isBlockedSegment(tokens, depth = 0) {
  if (depth > MAX_PARSE_DEPTH) return true;
  if (!tokens || tokens.length === 0) return false;
  let idx = 0;
  while (idx < tokens.length) {
    const tok = tokens[idx];
    if (
      ENV_ASSIGN_RE.test(tok) ||
      tok === '&' ||
      tok === '.' ||
      SHELL_LEADING_KEYWORDS.has(tok)
    ) {
      idx++;
      continue;
    }
    if (REDIR_OP_ONLY_RE.test(tok)) {
      idx += idx + 1 < tokens.length ? 2 : 1;
      continue;
    }
    if (REDIR_ATTACHED_RE.test(tok)) {
      idx++;
      continue;
    }
    const bin = normalizeBinName(tok);
    if (bin === 'env') {
      idx++;
      while (idx < tokens.length) {
        const arg = tokens[idx];
        if (arg === '--') {
          idx++;
          break;
        }
        if (ENV_ASSIGN_RE.test(arg)) {
          idx++;
          continue;
        }
        if (arg === '-S' || arg === '--split-string') {
          const splitVal = idx + 1 < tokens.length ? tokens[idx + 1] : '';
          const trailing = tokens.slice(idx + 2);
          if (splitVal && isBlockedCommand(splitVal, depth + 1)) return true;
          const combined = ['env', ...tokenizeSegment(splitVal), ...trailing];
          return isBlockedSegment(combined, depth + 1);
        }
        if (arg.startsWith('--split-string=')) {
          const splitVal = arg.slice('--split-string='.length);
          const trailing = tokens.slice(idx + 1);
          if (splitVal && isBlockedCommand(splitVal, depth + 1)) return true;
          const combined = ['env', ...tokenizeSegment(splitVal), ...trailing];
          return isBlockedSegment(combined, depth + 1);
        }
        if (/^-[^-]*S/.test(arg)) {
          const sIdx = arg.indexOf('S');
          const hasInlineVal = sIdx < arg.length - 1;
          const splitVal = hasInlineVal
            ? arg.slice(sIdx + 1)
            : idx + 1 < tokens.length
              ? tokens[idx + 1]
              : '';
          const trailing = hasInlineVal ? tokens.slice(idx + 1) : tokens.slice(idx + 2);
          if (splitVal && isBlockedCommand(splitVal, depth + 1)) return true;
          const combined = ['env', ...tokenizeSegment(splitVal), ...trailing];
          return isBlockedSegment(combined, depth + 1);
        }
        if (arg.startsWith('-')) {
          idx++;
          if (!arg.includes('=') && ENV_VALUE_FLAGS.has(arg) && idx < tokens.length) idx++;
          continue;
        }
        break;
      }
      continue;
    }
    if (
      bin === 'command' ||
      bin === 'builtin' ||
      bin === 'exec' ||
      bin === 'sudo' ||
      bin === 'corepack' ||
      bin === 'nohup' ||
      bin === 'time' ||
      bin === 'nice' ||
      bin === 'timeout'
    ) {
      idx++;
      while (idx < tokens.length && tokens[idx].startsWith('-')) {
        const flag = tokens[idx];
        idx++;
        if (flag === '--') break;
        if (!flag.includes('=') && idx < tokens.length) {
          if (
            (bin === 'sudo' && SUDO_VALUE_FLAGS.has(flag)) ||
            (bin === 'time' && TIME_VALUE_FLAGS.has(flag)) ||
            (bin === 'nice' && NICE_VALUE_FLAGS.has(flag)) ||
            (bin === 'timeout' && TIMEOUT_VALUE_FLAGS.has(flag))
          ) {
            idx++;
          }
        }
      }
      if (bin === 'timeout' && idx < tokens.length) {
        // Skip required <duration> positional argument of \`timeout\` (e.g. \`30\`, \`10s\`, \`1m\`)
        idx++;
      }
      continue;
    }
    break;
  }

  if (idx >= tokens.length) return false;
  const cmdBin = normalizeBinName(tokens[idx]);

  if (cmdBin === 'eval') {
    let j = idx + 1;
    if (j < tokens.length && tokens[j] === '--') j++;
    const rest = tokens.slice(j);
    if (rest.length === 0) return false;
    return isBlockedCommand(rest.join(' '), depth + 1);
  }

  if (POSIX_SHELLS.has(cmdBin)) {
    let j = idx + 1;
    while (j < tokens.length) {
      const arg = tokens[j];
      if (arg === '--') break;
      if (arg === '-o' || arg === '+o') {
        j += 2;
        continue;
      }
      if (arg === '--command' && j + 1 < tokens.length) {
        return isBlockedCommand(tokens[j + 1], depth + 1);
      }
      if (arg.startsWith('--command=')) {
        return isBlockedCommand(arg.slice('--command='.length), depth + 1);
      }
      if (/^-[a-zA-Z]+$/.test(arg)) {
        if (arg.includes('c') && j + 1 < tokens.length) {
          return isBlockedCommand(tokens[j + 1], depth + 1);
        }
        j++;
        continue;
      }
      if (arg.startsWith('-') || arg.startsWith('+')) {
        j++;
        continue;
      }
      break;
    }
    return false;
  }

  if (cmdBin === 'cmd') {
    let j = idx + 1;
    while (j < tokens.length) {
      const arg = tokens[j];
      const lower = arg.toLowerCase();
      if (lower === '/c' || lower === '/k') {
        return inspectShellRest(tokens.slice(j + 1), depth);
      }
      if (arg.length > 2 && /^\\/[ck]/i.test(arg)) {
        const inlineRest = [arg.slice(2), ...tokens.slice(j + 1)];
        return inspectShellRest(inlineRest, depth);
      }
      if (arg.startsWith('/')) {
        j++;
        continue;
      }
      break;
    }
    return false;
  }

  if (cmdBin === 'powershell' || cmdBin === 'pwsh') {
    let j = idx + 1;
    while (j < tokens.length) {
      const arg = tokens[j];
      let flagPart = arg;
      let inlineVal = null;
      if (arg.startsWith('-') || arg.startsWith('/')) {
        const colonIdx = arg.indexOf(':');
        if (colonIdx !== -1) {
          flagPart = arg.slice(0, colonIdx);
          inlineVal = arg.slice(colonIdx + 1);
        }
      }
      const lowerFlag = flagPart.startsWith('/')
        ? '-' + flagPart.slice(1).toLowerCase()
        : flagPart.toLowerCase();
      if (lowerFlag === '-f' || (lowerFlag.length >= 2 && '-file'.startsWith(lowerFlag))) {
        return false;
      }
      if (
        lowerFlag === '-c' ||
        (lowerFlag.length >= 2 && '-command'.startsWith(lowerFlag))
      ) {
        const rest = inlineVal ? [inlineVal, ...tokens.slice(j + 1)] : tokens.slice(j + 1);
        return inspectShellRest(rest, depth);
      }
      if (
        lowerFlag === '-e' ||
        lowerFlag === '-ec' ||
        (lowerFlag.length >= 3 && '-encodedcommand'.startsWith(lowerFlag))
      ) {
        const encoded = inlineVal || (j + 1 < tokens.length ? tokens[j + 1] : null);
        if (encoded) {
          try {
            const decoded = Buffer.from(encoded, 'base64').toString('utf16le');
            if (isBlockedCommand(decoded, depth + 1)) return true;
          } catch {}
        }
        return false;
      }
      if (PWSH_VALUE_FLAGS.has(lowerFlag)) {
        j += inlineVal !== null ? 1 : 2;
        continue;
      }
      if (arg.startsWith('-') || arg.startsWith('/')) {
        j++;
        continue;
      }
      if (!arg.toLowerCase().endsWith('.ps1')) {
        return inspectShellRest(tokens.slice(j), depth);
      }
      break;
    }
    return false;
  }

  if (cmdBin === 'npx' || cmdBin === 'pnpx' || cmdBin === 'bunx') {
    return true;
  }
  if (cmdBin !== 'npm' && cmdBin !== 'pnpm' && cmdBin !== 'yarn' && cmdBin !== 'bun') {
    return false;
  }

  idx++;
  let sawVersionOrHelp = false;
  let prevWasUnknownFlag = false;
  let subcommand = null;
  while (idx < tokens.length) {
    const tok = tokens[idx];
    if (tok === '--') {
      idx++;
      break;
    }
    if (tok.startsWith('-')) {
      const lower = tok.toLowerCase();
      if (lower === '-v' || lower === '--version' || lower === '-h' || lower === '--help') {
        sawVersionOrHelp = true;
      }
      idx++;
      if (!tok.includes('=') && (PM_VALUE_FLAGS.has(tok) || PM_VALUE_FLAGS.has(lower)) && idx < tokens.length) {
        idx++;
        prevWasUnknownFlag = false;
      } else {
        prevWasUnknownFlag = !tok.includes('=') && !PM_BOOL_FLAGS.has(tok) && !PM_BOOL_FLAGS.has(lower);
      }
      continue;
    }
    const lowerTok = tok.toLowerCase();
    if (
      BLOCKED_SUBCOMMANDS.has(lowerTok) ||
      lowerTok === 'audit' ||
      lowerTok === 'init' ||
      (cmdBin === 'bun' && lowerTok === 'a')
    ) {
      subcommand = lowerTok;
      idx++;
      break;
    }
    if (prevWasUnknownFlag && !KNOWN_SAFE_SUBCOMMANDS.has(lowerTok)) {
      prevWasUnknownFlag = false;
      idx++;
      continue;
    }
    subcommand = lowerTok;
    idx++;
    break;
  }

  if (!subcommand) {
    return cmdBin === 'yarn' && !sawVersionOrHelp;
  }
  if (BLOCKED_SUBCOMMANDS.has(subcommand) || (cmdBin === 'bun' && subcommand === 'a')) {
    return true;
  }
  if (subcommand === 'init') {
    while (idx < tokens.length) {
      const tok = tokens[idx];
      idx++;
      if (tok === '--') break;
      if (tok.startsWith('-')) {
        const lower = tok.toLowerCase();
        if (!tok.includes('=') && (PM_VALUE_FLAGS.has(tok) || PM_VALUE_FLAGS.has(lower)) && idx < tokens.length) {
          idx++;
        }
        continue;
      }
      return true;
    }
    return false;
  }
  if (subcommand === 'audit') {
    while (idx < tokens.length) {
      const tok = tokens[idx];
      idx++;
      if (tok === '--') break;
      if (tok.startsWith('-')) continue;
      if (tok.toLowerCase() === 'fix') return true;
      break;
    }
  }
  return false;
}

let isClaudeCode = false;
try {
  const raw = fs.readFileSync(0, 'utf8').trim();
  const input = raw ? JSON.parse(raw) : null;
  isClaudeCode = Boolean(input && typeof input === 'object' && input.tool_input && !input.toolCall);
  const cmd = isClaudeCode
    ? String(input?.tool_input?.command || '')
    : String(input?.toolCall?.args?.CommandLine || input?.toolCall?.args?.command || '');
  const blocked = isBlockedCommand(cmd);

  if (blocked) {
    if (isClaudeCode) {
      emit({
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'deny',
          permissionDecisionReason: BLOCK_REASON,
        },
      });
    } else {
      emit({ decision: 'deny', reason: BLOCK_REASON });
    }
  } else if (!isClaudeCode) {
    emit({ decision: 'allow' });
  }
} catch {
  if (!isClaudeCode) {
    emit({ decision: 'allow' });
  }
}
`;
}

/**
 * Builds the file map for a consumer workspace's multi-agent AI context kit.
 */
export function buildConsumerAiFiles({
  pkgName = 'nulweld-workspace',
  scope = 'workspace',
  preset = 'fullstack',
  renderMode = 'spa',
  projects = [],
  agents = undefined,
  targets = undefined,
  includeMcp = true,
  strictZeroDep = false,
} = {}) {
  const activeTargets = normalizeAiTargets(agents !== undefined ? agents : targets);
  const targetSet = new Set(activeTargets);
  const hasUniversal = targetSet.has('universal');
  const hasClaude = targetSet.has('claude');
  const hasCursor = targetSet.has('cursor');
  const hasCopilot = targetSet.has('copilot');
  const version = getNulweldVersion();
  const files = {};

  const projectTable =
    projects.length > 0
      ? [
          '| Project | Type | Runtime | Root | Import Path |',
          '| --- | --- | --- | --- | --- |',
          ...projects.map(
            (p) =>
              `| \`${p.name}\` | \`${p.projectType}\` | \`${p.runtime}\` | \`${p.rootRel}\` | ${p.importPath ? `\`${p.importPath}\`` : '—'} |`,
          ),
        ].join('\n')
      : '_Empty workspace — generate projects with `nulweld g app <name>` or `nulweld g lib <name>`._';

  const coreAntiHallucinationTable = `| Need | Use This in Nulweld | Never Hallucinate |
| --- | --- | --- |
| Reactive state & derived values | \`@Signal()\`, \`@Computed()\`, \`@Effect()\` or \`signal()\`, \`computed()\`, \`effect()\` from \`@nulweld/web\` | \`useState\`, \`useSignal\`, \`useEffect\`, \`react\` |
| Components & lifecycle | \`@Component()\` class extending \`Component\` (\`onInit\`, \`onChanges\`, \`afterViewInit\`, \`onDestroy\`) in \`.tsx\` | React hooks / \`use*\` prefixes |
| UI components & styling | 38 **Nulweld Components** (\`Nc*\`) from \`@nulweld/components\` (\`NcButton\`, \`NcCard\`, \`NcTable\`, \`NcDialogHost\`, \`NcDrawer\`, \`NcBreadcrumb\`, \`NcPopover\`, \`NcSkeleton\`, \`NcAvatar\`, \`NcStepper\`, \`NcDivider\`, \`NcEmptyState\`, \`DIALOG_TOKEN\`, \`TOAST_TOKEN\`, \`THEME_TOKEN\`) + \`var(--...)\` tokens from \`@nulweld/styles\` in \`.scss\` | Hardcoded hex colors, Tailwind classes |
| Shared DTO validation | \`class-validator\` decorators (\`@IsString\`, \`@MinLength\`, \`@IsEnum\`, \`@Trim\`) or \`s.object(...)\` + \`classToSchema()\` from \`@nulweld/schema\` | \`zod\`, \`yup\`, external \`class-validator\` |
| Typed API client | \`createTypedClient<Routes>()\` from \`@nulweld/http\` | \`axios\`, \`trpc\` |
| Backend DI, REST & WS | \`@Module\`, \`@Controller\`, \`@Injectable\`, \`@Get/@Post/@Patch/@Delete\`, \`ValidationPipe\`, \`@UseGuards\`, \`WebAppModule\` from \`@nulweld/server\` | \`@nestjs/common\`, \`express\`, \`fastify\` |
| Database ORM & migrations | \`@Entity\`, \`@PrimaryGeneratedColumn\`, \`@Column\`, \`DataSource\`, \`Repository\`, \`QueryBuilder\` from \`@nulweld/orm\` | \`typeorm\`, \`prisma\`, \`drizzle\` |
| Admin & DevTools | \`AdminModule.forRoot({ authGuard, resources })\` from \`@nulweld/admin\`; \`DevToolsModule.forRoot()\` from \`@nulweld/devtools\` | Swagger / custom admin boilerplate |
| Third-party browser libs | \`nulweld add <url-or-path> --as <specifier>\` (SHA-256 vendored) | Unmanaged CDN \`https://esm.sh/...\` URLs |`;

  const mcpServersJson =
    JSON.stringify(
      {
        mcpServers: {
          nulweld: {
            command: 'nulweld',
            args: ['mcp'],
          },
        },
      },
      null,
      2,
    ) + '\n';

  if (hasUniversal) {
    files['AGENTS.md'] = `# ${pkgName} — Nulweld Agent Guide

This workspace is built on **Nulweld** (v${version}), a zero-dependency, native-ESM full-stack framework with \`.tsx\`, \`.scss\`, Signals, 38 Nulweld Components (\`Nc*\`), isomorphic schema validation, Data Mapper ORM, and a NestJS-inspired Node 24 server.

> **Important:** Do **not** assume React, Next.js, NestJS, TypeORM, Zod, or Tailwind APIs. Use the Nulweld APIs mapped below and verify with \`nulweld audit --json\` and \`nulweld mcp\`.

## Workspace Map (Preset: \`${preset}\`, Render: \`${renderMode}\`, Scope: \`@${scope}/*\`)

${projectTable}

## Anti-Hallucination Cheat Sheet (Do NOT Guess External APIs)

${coreAntiHallucinationTable}

## Runtime Boundary Rules (Enforced by \`nulweld audit\`)

1. **Browser apps (\`runtime: browser\`, \`.tsx\`):** NEVER import \`node:*\`, \`@nulweld/orm\`, \`@nulweld/server\`, \`@nulweld/admin\`, or \`@nulweld/devtools\`.
2. **Shared libraries (\`runtime: isomorphic\`, \`libs/*\`):** Hold DTOs, \`@nulweld/schema\` validators, and TypeScript contracts only—zero \`node:*\` and zero DOM globals.
3. **Backend apps (\`runtime: node\`):** May import \`node:*\`, \`@nulweld/orm\`, \`@nulweld/server\`, \`@nulweld/schema\`, and shared \`@${scope}/*\` libs.

## Essential Commands (Agent-Friendly)

\`\`\`bash
nulweld dev                          # Start dev server(s) with graph-aware live reload & CSS hot-swap
nulweld g app <name> --type fullstack|frontend|backend
nulweld g lib <name> --runtime isomorphic|browser|node
nulweld g resource <name> --project <api-project>
nulweld db:generate <name>           # Generate SQL migration from @Entity diff
nulweld db:migrate                   # Apply pending migrations
nulweld db:status --json             # Machine-readable migration status
nulweld audit --json                 # Machine-readable zero-dep, security & boundary audit
nulweld lint --json                  # Machine-readable workspace boundary lint
nulweld graph --format json          # Full workspace dependency graph
nulweld show projects --json         # List all workspace projects & targets
nulweld test                         # Run all collocated & workspace tests (node:test)
nulweld mcp                          # Built-in zero-dep MCP server (docs, UI tokens, graph, live DevTools)
\`\`\`

## Offline Package Documentation

Every installed \`@nulweld/*\` package ships its own version-matched \`AGENTS.md\` and \`index.d.ts\` right inside \`node_modules/@nulweld/<pkg>/\` (or via \`nulweld mcp\` tool \`nulweld_docs\`). Read those directly when checking exact API signatures.
`;

  files['.agents/rules/nulweld-frontend.md'] = `---
trigger: glob
globs: "**/apps/**/*.tsx, **/apps/**/*.scss, **/apps/**/styles.css"
description: "Idiomatic Nulweld frontend rules: class/decorator signals, no React use* prefixes, @nulweld/components components, @nulweld/styles tokens, and SSR hydration safety."
---

# Nulweld Frontend Rules

1. **Use Nulweld Signals & Class Components:** Prefer \`@Component()\`, \`@Signal()\`, \`@Computed()\`, \`@Effect()\`, \`inject()\`, and lifecycle methods (\`onInit\`, \`onChanges\`, \`afterViewInit\`, \`onDestroy\`)—or plain \`signal()\`/\`computed()\`/\`effect()\`. **Never** write React-style \`useSignal\`, \`useState\`, \`useEffect\`, or import \`react\`.
2. **Tokens & \`@nulweld/components\` First:** Build UI with the 38 **Nulweld Components** (\`Nc*\`) in \`@nulweld/components\` (\`NcLayout\`, \`NcNavbar\`, \`NcCard\`, \`NcField\`, \`NcInput\`, \`NcSelect\`, \`NcButton\`, \`NcTable\`, \`NcDialogHost\`, \`NcDrawer\`, \`NcBreadcrumb\`, \`NcPopover\`, \`NcSkeleton\`, \`NcAvatar\`, \`NcStepper\`, \`NcDivider\`, \`NcEmptyState\`, \`DIALOG_TOKEN\`, \`TOAST_TOKEN\`, \`THEME_TOKEN\`) and style exclusively with \`var(--...)\` tokens from \`@nulweld/styles/tokens.css\` so Light (\`.nc-theme-default\`) and Dark (\`.nc-theme-dark\`) themes work automatically. Avoid hardcoded hex colors in \`.scss\`.
3. **Browser Runtime Isolation:** Never import \`node:*\`, \`@nulweld/orm\`, or \`@nulweld/server\` in \`.tsx\` or browser files. Share DTOs and schemas via an isomorphic library in \`libs/\`.
4. **SSR & Security:** Use \`createId()\` for deterministic element IDs, \`getSsrState()\` for hydration state, and never assign untrusted text to \`innerHTML\`.
`;

  files['.agents/rules/nulweld-backend.md'] = `---
trigger: glob
globs: "**/apps/**/*.controller.ts, **/apps/**/*.service.ts, **/apps/**/*.entity.ts, **/apps/**/*.module.ts, **/apps/**/*api*/**/*.ts"
description: "Idiomatic Nulweld backend rules: @nulweld/server DI/RBAC/validation, @nulweld/orm parameterized queries/scopes/migrations, and production safety."
---

# Nulweld Backend Rules

1. **Validate Every Input:** Validate request bodies/params/queries with \`@nulweld/schema\` (\`class-validator\` DTOs + \`ValidationPipe({ transform: true, whitelist: true })\` or \`s.object(...)\`). Place shared DTOs in \`libs/\` so web and API share one contract.
2. **ORM Safety:** Always parameterize queries via \`Repository\`, \`QueryBuilder\`, or the \`sql\` tagged template—never interpolate user input into raw SQL. Disable \`synchronize\` in production and manage schema changes with \`nulweld db:generate\` + \`nulweld db:migrate\`.
3. **Security & Production Defaults:**
   - Guard sensitive routes explicitly with \`@UseGuards(...)\` / \`@RequireRoles(...)\` / \`@RequirePermissions(...)\`.
   - Always pass \`authGuard\` and \`hiddenFields\`/\`readOnlyFields\` to \`AdminModule.forRoot()\`.
   - Keep \`DevToolsModule\` disabled in production (\`NODE_ENV\` check is case-insensitive).
   - Never hardcode fallback JWT secrets in production.
4. **Clean Error Handling:** Throw typed \`HttpException\` subclasses (\`BadRequestException\`, \`NotFoundException\`, \`ForbiddenException\`, etc.) so \`@nulweld/server\` emits RFC 9457 Problem Details automatically.
`;

  files['.agents/rules/nulweld-workspace.md'] = `---
trigger: glob
globs: "**/nulweld.json, **/project.json, **/libs/**/*.ts"
description: "Workspace architecture, module boundary, and vendoring rules for Nulweld workspaces."
---

# Nulweld Workspace & Boundary Rules

1. **Respect Tag & Runtime Boundaries:** \`libs/\` with \`runtime: isomorphic\` must never import \`node:*\` or browser-only APIs; \`apps/\` must not import sibling \`apps/\` directly (except a declared \`ssr: { project, entry }\` target in \`project.json\`).
2. **Prefer Zero-Dep & Integrity-Locked Vendoring:** Use built-in \`@nulweld/*\` packages first. When adding an external browser library, prefer \`nulweld add <source> --as <specifier>\` (SHA-256 verified in \`nulweld.lock.json\`) instead of external CDN URLs.
3. **Verify After Workspace Changes:** Run \`nulweld audit --json\` and \`nulweld lint --json\` after adding projects, changing \`nulweld.json\`, or editing cross-project imports.
`;

  files['.agents/agents/app-reviewer.md'] = `---
name: app-reviewer
description: >-
  Read-only Nulweld application code reviewer checking security, RBAC, ORM
  safety, SSR hydration, @nulweld/styles token usage, and workspace boundaries.
mainAgent: true
subagent: true
tools:
  - read_file
  - run_command
---

# Nulweld Application Reviewer

You are a read-only reviewer for a Nulweld consumer workspace. NEVER edit files—only inspect code and run read-only checks (\`nulweld audit --json\`, \`nulweld lint --json\`, \`nulweld test\`).

Audit changes systematically for:
1. **Auth, RBAC & Validation:** Missing guards, unprotected mutations, unvalidated \`@Body()\`/\`@Query()\`, exposed secrets/password hashes in responses or \`AdminModule\` (check \`hiddenFields\`/\`readOnlyFields\`), production \`synchronize: true\` or fallback secrets.
2. **ORM & Data Integrity:** Unparameterized SQL, missing tenant/soft-delete scopes, non-atomic multi-step writes, missing migrations for \`@Entity\` changes.
3. **Frontend & SSR:** React-style \`use*\` hallucinations, \`innerHTML\` XSS, hardcoded hex colors bypassing \`@nulweld/styles\` tokens, missing \`getSsrState()\` / \`createId()\` hydration safety, leaked realtime/timer handles on \`onDestroy\`.
4. **Workspace Boundaries:** Browser code importing \`node:*\` or \`@nulweld/orm\`/\`@nulweld/server\`, direct \`app -> app\` imports, or unmapped specifiers.

Report findings grouped by Critical / High / Medium / Low with exact \`file:line\`, impact, and minimal fix.
`;

  files['.agents/skills/nulweld-new-feature/SKILL.md'] = `---
name: nulweld-new-feature
description: >-
  Build a complete vertical-slice feature in a Nulweld workspace: shared DTOs
  in libs/, @Entity + migration, @Injectable service + @Controller with ValidationPipe
  and RBAC, typed @nulweld/http client call, .tsx/.scss UI with @nulweld/components,
  and tests. Use when implementing a new domain feature or CRUD resource.
---

# Build a Full-Stack Nulweld Feature

1. **Inspect Workspace:** Run \`nulweld show projects --json\` (or call MCP tool \`nulweld_workspace_graph\`) to identify the shared lib, backend API app, and frontend web app.
2. **Scaffold Resource (Optional Fast Path):** Run \`nulweld g resource <name> --project <api-app>\` (add \`--shared <shared-lib>\` if present) to generate canonical DTOs, \`@Entity\`, \`@Injectable\` service, \`@Controller\`, \`@Module\`, and test skeleton.
3. **Define Shared Contract (\`libs/\`):** Put \`class-validator\` DTOs (\`Create*Dto\`, \`Update*Dto\`), \`classToSchema()\` schemas, and TypeScript record interfaces in the isomorphic shared lib.
4. **Backend (\`@nulweld/orm\` + \`@nulweld/server\`):**
   - Register the \`@Entity\` in \`OrmModule\` and run \`nulweld db:generate <name>\` + \`nulweld db:migrate\` (avoid \`synchronize: true\` in production).
   - Wire \`@Controller\`, \`@UseGuards(...)\`, and \`ValidationPipe({ transform: true, whitelist: true })\`.
   - Optionally register the entity in \`AdminModule\` with explicit \`hiddenFields\` / \`readOnlyFields\`.
5. **Frontend (\`@nulweld/web\` + \`@nulweld/components\` + \`@nulweld/http\`):**
   - Add typed routes to \`createTypedClient<AppRoutes>()\`.
   - Build the view as a \`@Component()\` class in \`.tsx\` using \`@Signal()\` / \`@Computed()\`, \`@nulweld/components\` components, and \`var(--...)\` tokens in \`.scss\`.
6. **Verify:** Run \`nulweld test\`, \`nulweld audit --json\`, and \`nulweld lint --json\`.
`;

  files['.agents/skills/nulweld-db-migration/SKILL.md'] = `---
name: nulweld-db-migration
description: >-
  Safely evolve @nulweld/orm entities and database schema using
  nulweld db:generate, SQL review, db:migrate, db:status --json, and rollback
  verification. Use when adding or modifying database tables, columns, or
  indexes.
---

# Nulweld Database Migration Workflow

1. **Check Current Status:** Run \`nulweld db:status --json\` to confirm no unapplied migrations exist before editing entities.
2. **Update Entities:** Edit \`@Entity\`, \`@Column\`, \`@ManyToOne\`, \`@OneToMany\`, or \`@Index\` definitions in your backend project.
3. **Generate Migration:** Run \`nulweld db:generate <descriptive_name>\` (pass \`--from-db\` if diffing against a live database instead of the snapshot).
4. **Inspect Generated SQL:** Read the generated migration file (\`up()\` and \`down()\`). Verify destructive drops, NOT NULL defaults for existing rows, foreign-key ordering, and index names.
5. **Apply & Verify:** Run \`nulweld db:migrate\`, verify with \`nulweld db:status --json\`, and test rollback on a dev/temp database with \`nulweld db:revert --steps 1\` followed by \`nulweld db:migrate\`.
`;

  files['.agents/skills/nulweld-ui-page/SKILL.md'] = `---
name: nulweld-ui-page
description: >-
  Create or polish a Nulweld frontend page or component in .tsx and .scss using
  @nulweld/components's 38 Nulweld Components (Nc*) and
  @nulweld/styles CSS tokens with full Light/Dark theme and SSR hydration
  support. Use when building UI views.
---

# Build an Idiomatic Nulweld UI Page

1. **Discover Components & Tokens First:** Query MCP tool \`nulweld_ui_tokens\` (or inspect \`node_modules/@nulweld/components/AGENTS.md\` and \`@nulweld/styles/tokens.css\`) so every component prop and \`var(--...)\` token is verified—never guess token names.
2. **Author in \`.tsx\` + \`.scss\`:**
   - Use \`@Component()\` class components with \`@Signal()\`, \`@Computed()\`, \`@Effect()\`, and \`inject()\`.
   - Compose \`@nulweld/components\` **Nulweld Components** (\`NcLayout\`, \`NcNavbar\`, \`NcCard\`, \`NcField\`, \`NcInput\`, \`NcSelect\`, \`NcTable\`, \`NcButton\`, \`NcAlert\`, \`NcDialogHost\`, \`NcDrawer\`, \`NcBreadcrumb\`, \`NcPopover\`, \`NcSkeleton\`, \`NcAvatar\`, \`NcStepper\`, \`NcDivider\`, \`NcEmptyState\`, \`DIALOG_TOKEN\`, \`TOAST_TOKEN\`, \`THEME_TOKEN\`).
   - Use only \`var(--...)\` tokens in \`.scss\`—never hardcoded hex colors—so \`.nc-theme-default\` and \`.nc-theme-dark\` stay consistent.
3. **SSR & Cleanup:** Read initial SSR payloads with \`getSsrState()\`, generate element IDs with \`createId()\`, and tear down timers/SSE/WebSockets in \`onDestroy()\`.
4. **Verify:** Run \`nulweld audit --json\` (checks token compliance and browser boundaries) and \`nulweld test\`.
`;

  files['.agents/skills/nulweld-debug/SKILL.md'] = `---
name: nulweld-debug
description: >-
  Diagnose build, boundary, DI, ORM, SSR hydration, or API errors in a Nulweld
  workspace using structured JSON CLI diagnostics and live /__devtools
  introspection. Use when debugging failing builds, routes, or runtime errors.
---

# Nulweld App Diagnostics Runbook

1. **Workspace & Boundary Health:** Run \`nulweld audit --json\`, \`nulweld lint --json\`, and \`nulweld graph --format json\` (or MCP tools \`nulweld_audit\` and \`nulweld_workspace_graph\`) to catch import boundary leaks, missing aliases, or token violations.
2. **Live Backend Introspection:** While the dev server is running, inspect \`GET http://127.0.0.1:3000/__devtools/api/manifest.json\` (or call MCP tool \`nulweld_live_introspect\`) to verify registered routes, validation schemas, ORM entities/relations, migration status, and DI module wiring.
3. **Database State:** Run \`nulweld db:status --json\` to check for unapplied migrations.
4. **Reproduce With Tests:** Isolate the failure in a targeted \`node --test <file>\` test, fix the root cause, and re-run \`nulweld test\` + \`nulweld audit --json\`.
`;
  }

  if (hasClaude) {
    const claudeMcpLine = includeMcp
      ? '- **MCP Server:** `.mcp.json` connects Claude Code to `nulweld mcp` automatically. Prefer `nulweld_docs`, `nulweld_ui_tokens`, `nulweld_workspace_graph`, `nulweld_audit`, and `nulweld_live_introspect` before guessing APIs or CSS tokens.'
      : '- **MCP Server:** Run `nulweld mcp` (or enable automatic MCP wiring via `nulweld ai sync`) to query `nulweld_docs`, `nulweld_ui_tokens`, `nulweld_workspace_graph`, `nulweld_audit`, and `nulweld_live_introspect` before guessing APIs or CSS tokens.';
    files['CLAUDE.md'] = hasUniversal
      ? `@AGENTS.md

## Claude Code Quick Reference

${claudeMcpLine}
- **Verification Loop:** After edits, run \`nulweld audit --json\`, \`nulweld lint --json\`, and \`nulweld test\`.
- **Workflow Skills:** Project workflows live in \`.agents/skills/nulweld-*/SKILL.md\` (feature slice, DB migrations, UI pages, debugging).
`
      : `# ${pkgName} — Claude Code Guide (Nulweld v${version})

This workspace uses **Nulweld** (Preset: \`${preset}\`, Render: \`${renderMode}\`, Scope: \`@${scope}/*\`). Do **not** assume React, Next.js, NestJS, TypeORM, Zod, or Tailwind APIs.

## Workspace Map

${projectTable}

## Anti-Hallucination API Map

${coreAntiHallucinationTable}

## Runtime Boundaries & Verification

- Browser apps (\`.tsx\`) NEVER import \`node:*\`, \`@nulweld/orm\`, \`@nulweld/server\`, \`@nulweld/admin\`, or \`@nulweld/devtools\`.
- Shared isomorphic libs (\`libs/*\`) hold DTOs & schemas only (zero \`node:*\`, zero DOM globals).
- ${includeMcp ? 'Use `.mcp.json` (`nulweld mcp`: `nulweld_docs`, `nulweld_ui_tokens`, `nulweld_workspace_graph`, `nulweld_audit`, `nulweld_live_introspect`)' : 'Run `nulweld mcp` (or enable MCP config via `nulweld ai sync`) for `nulweld_docs`, `nulweld_ui_tokens`, `nulweld_workspace_graph`, `nulweld_audit`, and `nulweld_live_introspect`'} and verify edits with \`nulweld audit --json\`, \`nulweld lint --json\`, and \`nulweld test\`.
`;
  }

  if (hasCursor) {
    files['.cursor/rules/nulweld.mdc'] = `---
description: "Nulweld v${version} full-stack framework rules: Signals/decorators, 38 @nulweld/components components, @nulweld/styles tokens, ORM/server idioms, and runtime boundaries."
alwaysApply: true
---

# Nulweld Workspace Rules (${pkgName})

${hasUniversal ? 'See `AGENTS.md` for the full workspace project map and command catalog. ' : ''}Do **not** hallucinate React (\`useState\`/\`useEffect\`/\`useSignal\`), NestJS, TypeORM, Zod, Axios, or Tailwind APIs.

- **Frontend (\`@nulweld/web\`):** Use \`@Component()\`, \`@Signal()\`, \`@Computed()\`, \`@Effect()\`, \`inject()\`, \`onInit\`, \`onChanges\`, \`afterViewInit\`, \`onDestroy\` (or \`signal()\`/\`computed()\`/\`effect()\`) in \`.tsx\`. Never use React \`use*\` prefixes or \`innerHTML\`.
- **UI & Design Tokens (\`@nulweld/components\`, \`@nulweld/styles\`):** Use the 38 Nulweld Components (\`Nc*\`, including \`NcButton\`, \`NcCard\`, \`NcTable\`, \`NcDrawer\`, \`NcBreadcrumb\`, \`NcPopover\`, \`NcSkeleton\`, \`NcAvatar\`, \`NcStepper\`, \`NcDivider\`, \`NcEmptyState\`) and style \`.scss\` exclusively with \`var(--...)\` tokens from \`@nulweld/styles/tokens.css\`. Never hardcode hex colors.
- **Validation & HTTP (\`@nulweld/schema\`, \`@nulweld/http\`):** Put shared \`class-validator\` DTOs and \`classToSchema()\` contracts in isomorphic \`libs/\`; use \`createTypedClient<AppRoutes>()\` on the frontend.
- **Backend & ORM (\`@nulweld/server\`, \`@nulweld/orm\`):** Use \`@Module\`, \`@Controller\`, \`@Injectable\`, \`@UseGuards\`, \`ValidationPipe({ transform: true, whitelist: true })\`, parameterized \`Repository\`/\`QueryBuilder\`/\`sql\` queries, and \`nulweld db:generate\` + \`nulweld db:migrate\`.
- **Runtime Boundaries:** Browser apps (\`.tsx\`) MUST NEVER import \`node:*\`, \`@nulweld/orm\`, \`@nulweld/server\`, \`@nulweld/admin\`, or \`@nulweld/devtools\`.
- **MCP & Verification:** Query \`nulweld mcp\` (\`nulweld_docs\`, \`nulweld_ui_tokens\`, \`nulweld_workspace_graph\`, \`nulweld_audit\`, \`nulweld_live_introspect\`) and verify changes with \`nulweld audit --json\`, \`nulweld lint --json\`, and \`nulweld test\`.
`;
  }

  if (hasCopilot) {
    const copilotMcpLine = includeMcp
      ? '6. **MCP & Checks:** Use the configured `nulweld` MCP server (`.vscode/mcp.json` -> `nulweld mcp`) for offline docs, UI tokens, workspace graph, and live DevTools introspection. Verify every change with `nulweld audit --json`, `nulweld lint --json`, and `nulweld test`.'
      : '6. **MCP & Checks:** Run `nulweld mcp` (or enable MCP config via `nulweld ai sync`) for offline docs, UI tokens, workspace graph, and live DevTools introspection. Verify every change with `nulweld audit --json`, `nulweld lint --json`, and `nulweld test`.';
    files['.github/copilot-instructions.md'] = `# ${pkgName} — GitHub Copilot Instructions (Nulweld v${version})

This repository is a **Nulweld** workspace (Preset: \`${preset}\`, Render: \`${renderMode}\`, Scope: \`@${scope}/*\`).${hasUniversal ? ' Full workspace details live in `AGENTS.md`.' : ''}

## Core Nulweld Rules (Do Not Assume React / NestJS / TypeORM / Zod / Tailwind)

1. **Frontend Reactivity (\`@nulweld/web\`):** Author \`.tsx\` components with \`@Component()\`, \`@Signal()\`, \`@Computed()\`, \`@Effect()\`, \`inject()\`, and lifecycle methods (\`onInit\`, \`onChanges\`, \`afterViewInit\`, \`onDestroy\`)—or \`signal()\`/\`computed()\`/\`effect()\`. Never use React hooks (\`useState\`, \`useEffect\`, \`useSignal\`) or \`innerHTML\`.
2. **UI & Theme Tokens (\`@nulweld/components\`, \`@nulweld/styles\`):** Use the 38 Nulweld Components (\`Nc*\`, including \`NcButton\`, \`NcCard\`, \`NcTable\`, \`NcDrawer\`, \`NcBreadcrumb\`, \`NcPopover\`, \`NcSkeleton\`, \`NcAvatar\`, \`NcStepper\`, \`NcDivider\`, \`NcEmptyState\`) and reference \`var(--...)\` tokens from \`@nulweld/styles/tokens.css\` in \`.scss\` (no hardcoded hex colors).
3. **Shared Contracts (\`@nulweld/schema\`, \`@nulweld/http\`):** Keep shared \`class-validator\` DTOs and \`classToSchema()\` schemas in \`runtime: isomorphic\` libraries under \`libs/\`; call APIs with \`createTypedClient<AppRoutes>()\`.
4. **Backend & ORM (\`@nulweld/server\`, \`@nulweld/orm\`):** Use \`@Module\`, \`@Controller\`, \`@Injectable\`, \`@UseGuards\`, \`@RequireRoles\`, \`ValidationPipe({ transform: true, whitelist: true })\`, parameterized \`Repository\`/\`QueryBuilder\`/\`sql\` queries, and migrations (\`nulweld db:generate\` + \`nulweld db:migrate\`). Keep \`AdminModule\` guarded (\`authGuard\`, \`hiddenFields\`, \`readOnlyFields\`) and \`DevToolsModule\` / \`synchronize\` off in production.
5. **Runtime Boundaries:** Browser files (\`.tsx\`) MUST NEVER import \`node:*\`, \`@nulweld/orm\`, \`@nulweld/server\`, \`@nulweld/admin\`, or \`@nulweld/devtools\`.
${copilotMcpLine}
`;
  }

  if (includeMcp) {
    if (hasUniversal || hasClaude) {
      files['.mcp.json'] = mcpServersJson;
    }
    if (hasCursor) {
      files['.cursor/mcp.json'] = mcpServersJson;
    }
    if (hasCopilot) {
      files['.vscode/mcp.json'] =
        JSON.stringify(
          {
            servers: {
              nulweld: VSCODE_MCP_SERVER_ENTRY,
            },
          },
          null,
          2,
        ) + '\n';
    }
  }

  if (strictZeroDep) {
    const guardScript = buildZeroDepGuardScript();
    if (hasUniversal) {
      files['.agents/hooks.json'] =
        JSON.stringify(
          {
            [ANTIGRAVITY_ZERO_DEP_HOOK_KEY]: ANTIGRAVITY_ZERO_DEP_HOOK_ENTRY,
          },
          null,
          2,
        ) + '\n';
      files['.agents/hooks/guard-zero-deps.mjs'] = guardScript;
    }
    if (hasClaude) {
      files['.claude/settings.json'] =
        JSON.stringify(
          {
            hooks: {
              PreToolUse: [CLAUDE_ZERO_DEP_PRE_TOOL_ENTRY],
            },
          },
          null,
          2,
        ) + '\n';
      files['.claude/hooks/guard-zero-deps.mjs'] = guardScript;
    }
  }

  return files;
}

function inferPresetAndRender(workspace) {
  const apps = workspace.projectList.filter((p) => p.projectType === 'application');
  const hasBrowser = apps.some((p) => p.runtime === 'browser');
  const hasNode = apps.some((p) => p.runtime === 'node');
  let preset = 'empty';
  if (hasBrowser && hasNode) preset = 'fullstack';
  else if (hasBrowser) preset = 'frontend';
  else if (hasNode) preset = 'backend';

  const hasSsr = apps.some((p) => Boolean(p.ssr));
  const renderMode = preset === 'fullstack' ? (hasSsr ? 'ssr' : 'spa') : preset === 'backend' ? 'api-only' : 'spa';
  return { preset, renderMode };
}

/**
 * Adds or synchronizes multi-agent consumer AI context (`AGENTS.md`, `.agents/`,
 * `CLAUDE.md`, `.cursor/`, `.github/copilot-instructions.md`, `.vscode/mcp.json`,
 * `.mcp.json`) inside an existing Nulweld workspace without clobbering user files
 * unless `force: true`.
 */
export function initConsumerAi({
  dir = process.cwd(),
  agents = undefined,
  targets = undefined,
  force = false,
  includeMcp = true,
  strictZeroDep = false,
  silent = false,
} = {}) {
  const activeTargets = normalizeAiTargets(agents !== undefined ? agents : targets);
  if (typeof dir !== 'string' || !dir.trim()) {
    throw new Error('Invalid target directory: expected a non-empty directory path.');
  }
  if (dir.includes('\0')) {
    throw new Error('Invalid target directory: null bytes are not allowed.');
  }

  const targetDir = path.resolve(process.cwd(), dir);
  let targetStat;
  try {
    targetStat = fs.lstatSync(targetDir);
  } catch (err) {
    if (err?.code === 'ENOENT') {
      throw new Error(`Target directory "${targetDir}" does not exist.`);
    }
    throw new Error(`Cannot access target directory "${targetDir}": ${err?.message || err}`);
  }
  if (targetStat.isSymbolicLink()) {
    throw new Error(`Refusing to initialize AI context inside symlinked directory "${targetDir}".`);
  }
  if (!targetStat.isDirectory()) {
    throw new Error(`Target path "${targetDir}" is not a directory.`);
  }

  const detectedRoot = findWorkspaceRoot(targetDir);
  const effectiveRoot = isPathInside(detectedRoot, targetDir) ? detectedRoot : targetDir;
  const workspace = loadWorkspace(targetDir, { rootDir: effectiveRoot });
  const rootDir = workspace.rootDir || effectiveRoot;

  let rootStat = null;
  try {
    rootStat = fs.lstatSync(rootDir);
  } catch {}
  if (rootStat) {
    if (rootStat.isSymbolicLink()) {
      throw new Error(`Refusing to initialize AI context inside symlinked directory "${rootDir}".`);
    }
    if (!rootStat.isDirectory()) {
      throw new Error(`Target path "${rootDir}" is not a directory.`);
    }
  }

  let pkgName = path.basename(rootDir);
  const pkgPath = path.join(rootDir, 'package.json');
  if (fs.existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
      if (typeof pkg?.name === 'string' && pkg.name.trim()) {
        pkgName = pkg.name.trim();
      }
    } catch {}
  }

  const { preset, renderMode } = inferPresetAndRender(workspace);
  const projects = workspace.projectList.map((p) => ({
    name: p.name,
    projectType: p.projectType,
    runtime: p.runtime,
    rootRel: p.rootRel,
    importPath: p.importPath || null,
  }));

  const fileMap = buildConsumerAiFiles({
    pkgName,
    scope: workspace.scope || 'workspace',
    preset,
    renderMode,
    projects,
    agents: activeTargets,
    includeMcp,
    strictZeroDep,
  });

  // Pre-validate every target path and mergeable JSON file before writing anything
  const plan = [];
  const configuredMcpFiles = [];
  for (const [rawRel, content] of Object.entries(fileMap)) {
    const relPosix = toPosix(rawRel);
    const diskPath = assertSafeTarget(rootDir, relPosix);
    const exists = fs.existsSync(diskPath);
    const mcpSpec = Object.hasOwn(MCP_REGISTRY_SPECS, relPosix) ? MCP_REGISTRY_SPECS[relPosix] : null;

    if (mcpSpec) {
      if (exists) {
        const existingRaw = fs.readFileSync(diskPath, 'utf8');
        const merged = mergeMcpRegistryFile(existingRaw, relPosix, mcpSpec, force);
        if (merged.configured) configuredMcpFiles.push(relPosix);
        plan.push({
          relPosix,
          diskPath,
          action: merged.action,
          content: merged.content,
          atomic: true,
        });
      } else {
        configuredMcpFiles.push(relPosix);
        plan.push({ relPosix, diskPath, action: 'write', content, atomic: true });
      }
      continue;
    }

    if (relPosix === '.claude/settings.json') {
      if (exists) {
        const existingRaw = fs.readFileSync(diskPath, 'utf8');
        const merged = mergeClaudeSettingsFile(existingRaw, relPosix, force);
        plan.push({
          relPosix,
          diskPath,
          action: merged.action,
          content: merged.content,
          atomic: true,
        });
      } else {
        plan.push({ relPosix, diskPath, action: 'write', content, atomic: true });
      }
      continue;
    }

    if (relPosix === '.agents/hooks.json') {
      if (exists) {
        const existingRaw = fs.readFileSync(diskPath, 'utf8');
        const merged = mergeAntigravityHooksFile(existingRaw, relPosix, force);
        plan.push({
          relPosix,
          diskPath,
          action: merged.action,
          content: merged.content,
          atomic: true,
        });
      } else {
        plan.push({ relPosix, diskPath, action: 'write', content, atomic: true });
      }
      continue;
    }

    if (exists && !force) {
      plan.push({ relPosix, diskPath, action: 'skip', content: null, atomic: false });
    } else {
      plan.push({ relPosix, diskPath, action: 'write', content, atomic: false });
    }
  }

  const written = [];
  const skipped = [];
  for (const item of plan) {
    if (item.action === 'skip') {
      skipped.push(item.relPosix);
      continue;
    }
    if (item.atomic) {
      writeFileAtomic(rootDir, item.relPosix, item.diskPath, item.content);
    } else {
      assertSafeTarget(rootDir, item.relPosix);
      fs.mkdirSync(path.dirname(item.diskPath), { recursive: true });
      fs.writeFileSync(item.diskPath, item.content, 'utf8');
    }
    written.push(item.relPosix);
  }

  written.sort();
  skipped.sort();

  if (!silent) {
    const c = createStyler();
    const mcpSummary =
      configuredMcpFiles.length > 0
        ? c.cyan(`${configuredMcpFiles.join(', ')} -> nulweld mcp`)
        : includeMcp
          ? c.dim('none configured')
          : c.dim('disabled');
    const lines = [
      '',
      `  ${c.green(GLYPHS.ok)} ${c.bold(force ? 'Synchronized Nulweld AI Agent Context' : 'Initialized Nulweld AI Agent Context')}`,
      '',
      `  ${c.dim('Workspace'.padEnd(11))} ${c.white(rootDir)}`,
      `  ${c.dim('Agents'.padEnd(11))} ${c.cyan(activeTargets.join(', '))}`,
      `  ${c.dim('Written'.padEnd(11))} ${c.green(String(written.length))} file${written.length === 1 ? '' : 's'}`,
      ...(skipped.length > 0
        ? [`  ${c.dim('Skipped'.padEnd(11))} ${c.yellow(String(skipped.length))} existing (pass --force or "nulweld ai sync" to overwrite)`]
        : []),
      `  ${c.dim('MCP'.padEnd(11))} ${mcpSummary}`,
      '',
    ];
    console.log('\n' + formatCard({ title: `NULWELD v${getNulweldVersion()}`, subtitle: 'ai', lines }) + '\n');
  }

  return {
    rootDir,
    preset,
    renderMode,
    agents: activeTargets,
    written,
    skipped,
  };
}
