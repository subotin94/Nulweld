#!/usr/bin/env node
/**
 * Antigravity PreToolUse hook for `run_command` in the Nulweld workspace.
 *
 * Enforces:
 * - Hard Rule #1: blocks commands that install external packages or generate
 *   `node_modules` / npm / yarn / pnpm / bun lockfiles (`npm install`, `npx`, etc.).
 * - Explicit confirmation (`force_ask`) on remote `git push` and destructive
 *   `git reset --hard` / `git clean -f` operations.
 *
 * Strict protojson contract: reads camelCase JSON from stdin, emits only
 * valid PreToolUse camelCase JSON (`decision`, optional `reason`) to stdout.
 */

import fs from 'node:fs';

function emit(payload) {
  process.stdout.write(JSON.stringify(payload) + '\n');
}

/**
 * Strip quoted literals so commit messages, echo strings, and inline scripts
 * do not trigger false positives on command-level regex checks.
 */
function stripQuotedStrings(cmd) {
  let out = '';
  let quote = null;
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i];
    if (quote) {
      if (ch === '\\' && quote === '"' && i + 1 < cmd.length) {
        i++;
        continue;
      }
      if (ch === '`' && quote === '"' && i + 1 < cmd.length) {
        i++;
        continue;
      }
      if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      out += ' ';
      continue;
    }
    out += ch;
  }
  return out;
}

function splitCommandSegments(cmd) {
  const unquoted = stripQuotedStrings(cmd);
  return unquoted
    .split(/(?:&&|\|\||[;\r\n|])+/)
    .map((seg) => seg.trim())
    .filter(Boolean);
}

/**
 * Strip leading shell env assignments (`FOO=bar ...`, `cmd /c ...`, `& ...`).
 */
function normalizeSegment(seg) {
  let s = seg.replace(/^[&.\s]+/, '').trim();
  while (/^[A-Za-z_][A-Za-z0-9_]*=\S*\s+/.test(s)) {
    s = s.replace(/^[A-Za-z_][A-Za-z0-9_]*=\S*\s+/, '').trim();
  }
  return s;
}

function checkCommand(commandLine) {
  const segments = splitCommandSegments(commandLine);

  for (const rawSeg of segments) {
    const seg = normalizeSegment(rawSeg);
    if (!seg) continue;

    // 1. Block external package managers & npx (Hard Rule #1: 0 external deps, 0 node_modules, 0 lockfiles)
    if (
      /^(?:npm(?:\.cmd)?)\s+(?:i|install|ci|add|it|install-test|update|up|upgrade|link|uninstall|remove|rm|un|dedupe|fund)\b/i.test(seg) ||
      /^(?:npm(?:\.cmd)?)\s+audit\s+fix\b/i.test(seg) ||
      /^(?:npx(?:\.cmd)?)\b/i.test(seg) ||
      /^(?:pnpm(?:\.cmd)?|yarn(?:\.cmd)?)\s+(?:i|install|add|dlx|up|upgrade|link)\b/i.test(seg) ||
      /^(?:bun(?:\.cmd)?)\s+(?:i|install|add|x)\b/i.test(seg) ||
      /^(?:yarn(?:\.cmd)?)\s*$/i.test(seg)
    ) {
      return {
        decision: 'deny',
        reason:
          'Blocked by Nulweld zero-dependency guard (Hard Rule #1): external package installation, npx, node_modules, and npm/yarn/pnpm lockfiles are forbidden in this repository.',
      };
    }

    // 2. Require explicit confirmation on git force-push / remote push / destructive worktree resets
    if (/^git(?:\.exe)?\b(?:\s+-C\s+\S+)*\s+push\b/i.test(seg)) {
      const isForce = /\s(?:--force(?:-with-lease)?|-f)\b/.test(seg);
      return {
        decision: 'force_ask',
        reason: isForce
          ? 'Force-pushing to a remote repository requires explicit confirmation.'
          : 'Pushing commits to a remote repository requires explicit confirmation (ensure audit, lint, tests, and pack verification passed).',
      };
    }

    if (
      /^git(?:\.exe)?\b(?:\s+-C\s+\S+)*\s+reset\b.*\s--hard\b/i.test(seg) ||
      /^git(?:\.exe)?\b(?:\s+-C\s+\S+)*\s+clean\b.*\s-[a-zA-Z]*f/i.test(seg)
    ) {
      return {
        decision: 'force_ask',
        reason: 'Destructive git reset/clean operation requires explicit confirmation.',
      };
    }
  }

  return { decision: 'allow' };
}

try {
  const raw = fs.readFileSync(0, 'utf8').trim();
  if (!raw) {
    emit({ decision: 'allow' });
    process.exit(0);
  }
  const input = JSON.parse(raw);
  const cmd = input?.toolCall?.args?.CommandLine;
  if (typeof cmd !== 'string' || !cmd.trim()) {
    emit({ decision: 'allow' });
    process.exit(0);
  }
  emit(checkCommand(cmd));
} catch {
  // Fail open on malformed hook input
  emit({ decision: 'allow' });
}
