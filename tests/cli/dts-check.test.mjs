import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '../..');
const PACKAGES_DIR = path.join(REPO_ROOT, 'packages');

function walkDtsFiles(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === '.git' || entry.name === 'node_modules') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkDtsFiles(full, out);
    else if (entry.name.endsWith('.d.ts')) out.push(full);
  }
  return out;
}

function stripDtsComments(dtsSource) {
  return dtsSource
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/[^\r\n]*/g, '');
}

function collectDeclaredExportNames(dtsSource, baseDir = null, visited = new Set()) {
  const names = new Set();
  const stripped = stripDtsComments(dtsSource);

  const declRe =
    /\bexport\s+(?:declare\s+)?(?:abstract\s+)?(?:async\s+)?(?:const|let|var|function|class|interface|type|enum|namespace)\s+([A-Za-z_$][A-Za-z0-9_$]*)/g;
  let m;
  while ((m = declRe.exec(stripped)) !== null) {
    names.add(m[1]);
  }

  const braceRe = /\bexport\s+(?:type\s+)?\{([^}]+)\}/g;
  while ((m = braceRe.exec(stripped)) !== null) {
    for (const part of m[1].split(',')) {
      const cleaned = part.replace(/\btype\s+/g, '').trim();
      if (!cleaned) continue;
      const asMatch = /\bas\s+([A-Za-z_$][A-Za-z0-9_$]*)$/.exec(cleaned);
      if (asMatch) names.add(asMatch[1]);
      else {
        const ident = /^([A-Za-z_$][A-Za-z0-9_$]*)$/.exec(cleaned);
        if (ident) names.add(ident[1]);
      }
    }
  }

  if (baseDir) {
    const starRe = /\bexport\s+\*\s+from\s+['"](\.[^'"]+)['"]/g;
    while ((m = starRe.exec(stripped)) !== null) {
      const subFile = path.resolve(baseDir, m[1].replace(/\.(?:m?js)$/, '.d.ts'));
      if (fs.existsSync(subFile) && !visited.has(subFile)) {
        visited.add(subFile);
        for (const n of collectDeclaredExportNames(fs.readFileSync(subFile, 'utf8'), path.dirname(subFile), visited)) {
          names.add(n);
        }
      }
    }
  }
  return names;
}

function collectDeclaredRuntimeValueExportNames(dtsSource, baseDir = null, visited = new Set()) {
  const names = new Set();
  const stripped = stripDtsComments(dtsSource);

  const valueDeclRe =
    /\bexport\s+(?:declare\s+)?(?:abstract\s+)?(?:async\s+)?(?:const|let|var|function|class|enum)\s+([A-Za-z_$][A-Za-z0-9_$]*)/g;
  let m;
  while ((m = valueDeclRe.exec(stripped)) !== null) {
    names.add(m[1]);
  }

  // Non-`export type { ... }` named export clauses declare runtime value exports (skipping inline `type Foo`)
  const valueBraceRe = /\bexport\s+\{([^}]+)\}/g;
  while ((m = valueBraceRe.exec(stripped)) !== null) {
    for (const part of m[1].split(',')) {
      const trimmed = part.trim();
      if (!trimmed || /^type\s+/.test(trimmed)) continue;
      const asMatch = /\bas\s+([A-Za-z_$][A-Za-z0-9_$]*)$/.exec(trimmed);
      if (asMatch) names.add(asMatch[1]);
      else {
        const ident = /^([A-Za-z_$][A-Za-z0-9_$]*)$/.exec(trimmed);
        if (ident) names.add(ident[1]);
      }
    }
  }

  if (baseDir) {
    const starRe = /\bexport\s+\*\s+from\s+['"](\.[^'"]+)['"]/g;
    while ((m = starRe.exec(stripped)) !== null) {
      const subFile = path.resolve(baseDir, m[1].replace(/\.(?:m?js)$/, '.d.ts'));
      if (fs.existsSync(subFile) && !visited.has(subFile)) {
        visited.add(subFile);
        for (const n of collectDeclaredRuntimeValueExportNames(fs.readFileSync(subFile, 'utf8'), path.dirname(subFile), visited)) {
          names.add(n);
        }
      }
    }
  }
  return names;
}

describe('TypeScript Declaration (.d.ts) Integrity & Export Parity', () => {
  it('ensures every tsconfig.json path mapping and package.json types target exists on disk', () => {
    const tsconfig = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'tsconfig.json'), 'utf8'));
    for (const [spec, targets] of Object.entries(tsconfig.compilerOptions.paths || {})) {
      for (const rel of targets) {
        const checkRel = rel.endsWith('/*') ? rel.slice(0, -2) : rel;
        const abs = path.resolve(REPO_ROOT, checkRel);
        assert.ok(fs.existsSync(abs), `tsconfig.json path "${spec}" -> "${rel}" does not exist`);
      }
    }

    for (const entry of fs.readdirSync(PACKAGES_DIR, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const pkgDir = path.join(PACKAGES_DIR, entry.name);
      const pkgPath = path.join(pkgDir, 'package.json');
      if (!fs.existsSync(pkgPath)) continue;
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
      if (typeof pkg.types === 'string') {
        assert.ok(
          fs.existsSync(path.resolve(pkgDir, pkg.types)),
          `${pkg.name}: package.json "types" target "${pkg.types}" does not exist`,
        );
      }
      if (pkg.exports && typeof pkg.exports === 'object') {
        for (const [sub, target] of Object.entries(pkg.exports)) {
          if (target && typeof target === 'object' && typeof target.types === 'string') {
            assert.ok(
              fs.existsSync(path.resolve(pkgDir, target.types)),
              `${pkg.name} export "${sub}": types target "${target.types}" does not exist`,
            );
          }
        }
      }
    }
  });

  it('prevents TS2484 duplicate local-declaration vs re-export collisions across all .d.ts files', () => {
    const dtsFiles = walkDtsFiles(PACKAGES_DIR);
    assert.ok(dtsFiles.length >= 10);

    for (const file of dtsFiles) {
      const src = fs.readFileSync(file, 'utf8')
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/\/\/[^\r\n]*/g, '');

      const localExports = new Set();
      const localRe =
        /\bexport\s+(?:declare\s+)?(?:abstract\s+)?(?:const|let|var|function|class|interface|type|enum|namespace)\s+([A-Za-z_$][A-Za-z0-9_$]*)/g;
      let m;
      while ((m = localRe.exec(src)) !== null) {
        localExports.add(m[1]);
      }

      const reExportRe = /\bexport\s+(?:type\s+)?\{([^}]+)\}\s*from\s*['"][^'"]+['"]/g;
      while ((m = reExportRe.exec(src)) !== null) {
        for (const part of m[1].split(',')) {
          const cleaned = part.replace(/\btype\s+/g, '').trim();
          if (!cleaned) continue;
          const asMatch = /\bas\s+([A-Za-z_$][A-Za-z0-9_$]*)$/.exec(cleaned);
          const exportedName = asMatch ? asMatch[1] : cleaned;
          assert.equal(
            localExports.has(exportedName),
            false,
            `TS2484 collision in ${path.relative(REPO_ROOT, file)}: "${exportedName}" is both locally declared and re-exported from another module`,
          );
        }
      }
    }
  });

  it('verifies packages/core/index.d.ts fixes TS2344 SimpleChanges constraint & getSsrState undefined overload', () => {
    const coreDts = fs.readFileSync(path.join(PACKAGES_DIR, 'core', 'index.d.ts'), 'utf8');
    assert.equal(
      /export type SimpleChanges<P extends Record<string, any>/.test(coreDts),
      false,
      'SimpleChanges<P> must not impose extends Record<string, any> while Component<P> is unconstrained (TS2344)',
    );
    assert.ok(
      /export function getSsrState<T = any>\(\s*fallback:\s*undefined,\s*options\?:/.test(coreDts),
      'getSsrState must include an overload accepting fallback: undefined with options',
    );
  });

  it('auto-discovers every types entry from every packages/*/package.json exports map and verifies bidirectional runtime-vs-declaration export parity', async () => {
    const discovered = [];
    const seenPairs = new Set();

    for (const entry of fs.readdirSync(PACKAGES_DIR, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const pkgDir = path.join(PACKAGES_DIR, entry.name);
      const pkgPath = path.join(pkgDir, 'package.json');
      if (!fs.existsSync(pkgPath)) continue;
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));

      const addPair = (subpath, relTypes, relJs) => {
        if (typeof relTypes !== 'string' || typeof relJs !== 'string') return;
        const absDts = path.resolve(pkgDir, relTypes);
        const absJs = path.resolve(pkgDir, relJs);
        const pairKey = `${absJs}::${absDts}`;
        if (seenPairs.has(pairKey)) return;
        seenPairs.add(pairKey);
        discovered.push({
          pkgName: pkg.name,
          dirName: entry.name,
          subpath,
          absJs,
          absDts,
          relDts: path.relative(REPO_ROOT, absDts).split(path.sep).join('/'),
        });
      };

      if (pkg.exports && typeof pkg.exports === 'object' && !Array.isArray(pkg.exports)) {
        for (const [sub, target] of Object.entries(pkg.exports)) {
          if (target && typeof target === 'object' && typeof target.types === 'string') {
            const jsRel = target.default || target.import || target.node;
            addPair(sub, target.types, jsRel);
          }
        }
      }
      if (typeof pkg.types === 'string' && typeof pkg.main === 'string') {
        addPair('.', pkg.types, pkg.main);
      }
    }

    const relDtsSet = new Set(discovered.map((d) => d.relDts));
    for (const requiredDts of [
      'packages/core/index.d.ts',
      'packages/core/jsx-runtime.d.ts',
      'packages/router/index.d.ts',
      'packages/i18n/index.d.ts',
      'packages/http/index.d.ts',
      'packages/schema/index.d.ts',
      'packages/orm/index.d.ts',
      'packages/server/index.d.ts',
      'packages/server/register.d.ts',
      'packages/server/decorators.d.ts',
      'packages/server/testing.d.ts',
      'packages/server/metadata.d.ts',
      'packages/components/index.d.ts',
      'packages/devtools/index.d.ts',
      'packages/admin/index.d.ts',
      'packages/cli/index.d.ts',
    ]) {
      assert.ok(relDtsSet.has(requiredDts), `Expected auto-discovery to cover ${requiredDts}`);
    }

    for (const target of discovered) {
      assert.ok(fs.existsSync(target.absJs), `Missing runtime entry ${target.absJs} for ${target.pkgName} (${target.subpath})`);
      assert.ok(fs.existsSync(target.absDts), `Missing declaration file ${target.absDts} for ${target.pkgName} (${target.subpath})`);

      const mod = await import(pathToFileURL(target.absJs).href);
      const runtimeKeys = new Set(Object.keys(mod).filter((k) => k !== 'default'));
      const dtsText = fs.readFileSync(target.absDts, 'utf8');
      const dtsDir = path.dirname(target.absDts);

      const allDeclared = collectDeclaredExportNames(dtsText, dtsDir, new Set([target.absDts]));
      const declaredValues = collectDeclaredRuntimeValueExportNames(dtsText, dtsDir, new Set([target.absDts]));

      // Forward check: every runtime export must be declared in .d.ts
      const missingInDts = [...runtimeKeys].filter((k) => !allDeclared.has(k));
      assert.deepEqual(
        missingInDts,
        [],
        `${target.relDts} (${target.pkgName} ${target.subpath}) is missing declarations for runtime exports: ${missingInDts.join(', ')}`,
      );

      // Reverse check: every declared runtime value export in .d.ts must exist at runtime
      const extraInDts = [...declaredValues].filter((k) => !runtimeKeys.has(k));
      assert.deepEqual(
        extraInDts,
        [],
        `${target.relDts} (${target.pkgName} ${target.subpath}) declares runtime exports missing from JS module: ${extraInDts.join(', ')}`,
      );
    }
  });

  it('H-23: verifies @nulweld/cli index.d.ts function parameter counts, positional parameter names, and key return shapes match runtime implementations', async () => {
    const cliMod = await import(pathToFileURL(path.join(PACKAGES_DIR, 'cli', 'nulweld.mjs')).href);
    const cliDts = stripDtsComments(fs.readFileSync(path.join(PACKAGES_DIR, 'cli', 'index.d.ts'), 'utf8'));

    function splitTopLevelParams(paramListStr) {
      const parts = [];
      let cur = '';
      let paren = 0;
      let brace = 0;
      let bracket = 0;
      let angle = 0;
      let quote = null;
      for (let i = 0; i < paramListStr.length; i++) {
        const ch = paramListStr[i];
        if (quote) {
          cur += ch;
          if (ch === '\\' && i + 1 < paramListStr.length) {
            cur += paramListStr[++i];
            continue;
          }
          if (ch === quote) quote = null;
          continue;
        }
        if (ch === '"' || ch === "'" || ch === '`') {
          quote = ch;
          cur += ch;
          continue;
        }
        if (ch === '=' && paramListStr[i + 1] === '>') {
          cur += '=>';
          i++;
          continue;
        }
        if (ch === '(') paren++;
        else if (ch === ')' && paren > 0) paren--;
        else if (ch === '{') brace++;
        else if (ch === '}' && brace > 0) brace--;
        else if (ch === '[') bracket++;
        else if (ch === ']' && bracket > 0) bracket--;
        else if (ch === '<') angle++;
        else if (ch === '>' && angle > 0) angle--;
        else if (ch === ',' && paren === 0 && brace === 0 && bracket === 0 && angle === 0) {
          if (cur.trim()) parts.push(cur.trim());
          cur = '';
          continue;
        }
        cur += ch;
      }
      if (cur.trim()) parts.push(cur.trim());
      return parts;
    }

    function extractBalancedParen(src, openIdx) {
      let depth = 0;
      let quote = null;
      for (let i = openIdx; i < src.length; i++) {
        const ch = src[i];
        if (quote) {
          if (ch === '\\') { i++; continue; }
          if (ch === quote) quote = null;
          continue;
        }
        if (ch === '"' || ch === "'" || ch === '`') { quote = ch; continue; }
        if (ch === '(') depth++;
        else if (ch === ')') {
          depth--;
          if (depth === 0) return i;
        }
      }
      return -1;
    }

    function parseRuntimeFnParams(fn) {
      const raw = stripDtsComments(Function.prototype.toString.call(fn));
      const openIdx = raw.indexOf('(');
      assert.ok(openIdx !== -1, `Could not parse parameter list for ${fn.name}`);
      const closeIdx = extractBalancedParen(raw, openIdx);
      assert.ok(closeIdx !== -1, `Unclosed parameter list for ${fn.name}`);
      const inner = raw.slice(openIdx + 1, closeIdx).trim();
      if (!inner) return [];
      return splitTopLevelParams(inner).map((rawParam) => {
        const isRest = rawParam.startsWith('...');
        const body = isRest ? rawParam.slice(3).trim() : rawParam;
        const isDestructured = body.startsWith('{') || body.startsWith('[');
        const nameMatch = isDestructured ? null : /^([A-Za-z_$][A-Za-z0-9_$]*)/.exec(body);
        return {
          name: nameMatch ? nameMatch[1] : null,
          isDestructured,
          isRest,
        };
      });
    }

    // Extract all `export declare function <name>(...)` declarations from packages/cli/index.d.ts
    const dtsFns = new Map();
    const fnDeclRe = /\bexport\s+declare\s+function\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*(?:<[^>]*>)?\s*\(/g;
    let match;
    while ((match = fnDeclRe.exec(cliDts)) !== null) {
      const fnName = match[1];
      const openIdx = match.index + match[0].length - 1;
      const closeIdx = extractBalancedParen(cliDts, openIdx);
      assert.ok(closeIdx !== -1, `Unclosed .d.ts parameter list for ${fnName}`);
      const inner = cliDts.slice(openIdx + 1, closeIdx).trim();
      const params = inner
        ? splitTopLevelParams(inner).map((rawParam) => {
            const isRest = rawParam.startsWith('...');
            const body = isRest ? rawParam.slice(3).trim() : rawParam;
            const nameMatch = /^([A-Za-z_$][A-Za-z0-9_$]*)/.exec(body);
            return { name: nameMatch ? nameMatch[1] : null, isRest };
          })
        : [];
      if (!dtsFns.has(fnName)) dtsFns.set(fnName, []);
      dtsFns.get(fnName).push(params);
    }

    // Verify every exported runtime function in @nulweld/cli matches parameter count & positional parameter names
    let checkedFunctions = 0;
    for (const [exportName, val] of Object.entries(cliMod)) {
      if (typeof val !== 'function') continue;
      checkedFunctions++;
      const overloads = dtsFns.get(exportName);
      assert.ok(overloads && overloads.length > 0, `packages/cli/index.d.ts is missing function declaration for ${exportName}`);

      const runtimeParams = parseRuntimeFnParams(val);
      const anyMatches = overloads.some((dtsParams) => {
        if (dtsParams.length !== runtimeParams.length) return false;
        for (let i = 0; i < runtimeParams.length; i++) {
          const rt = runtimeParams[i];
          const dt = dtsParams[i];
          if (rt.name && dt.name !== rt.name) return false;
        }
        return true;
      });
      assert.ok(
        anyMatches,
        `packages/cli/index.d.ts signature mismatch for "${exportName}": runtime=(${runtimeParams.map((p) => p.name || '{...}').join(', ')}) vs .d.ts=(${overloads.map((o) => o.map((p) => p.name).join(', ')).join(' | ')})`,
      );
    }
    assert.ok(checkedFunctions >= 35, `Expected at least 35 @nulweld/cli functions checked, got ${checkedFunctions}`);

    // Explicitly verify the 10 key type/return-shape fixes in packages/cli/index.d.ts
    assert.match(cliDts, /export interface ProjectGraph\s*\{[\s\S]*?dependencies:\s*Record<string,\s*Set<string>>;/);
    assert.match(cliDts, /export interface ProjectGraph\s*\{[\s\S]*?dependents:\s*Record<string,\s*Set<string>>;/);
    assert.match(cliDts, /export interface ProjectGraph\s*\{[\s\S]*?edges:\s*ProjectGraphEdge\[\];/);
    assert.match(cliDts, /export interface ProjectGraph\s*\{[\s\S]*?importEdges:\s*ProjectImportEdge\[\];/);
    assert.match(cliDts, /buildTaskGraph\([\s\S]*?\):\s*Map<string,\s*TaskGraphNode>;/);
    assert.match(cliDts, /resetCache\([\s\S]*?\):\s*\{\s*cleared:\s*boolean;\s*cacheDir:\s*string\s*\};/);
    assert.match(cliDts, /resolveProjectTarget\([\s\S]*?projectName:\s*string[\s\S]*?\):\s*\{\s*project:\s*WorkspaceProject;\s*target:\s*Record<string,\s*unknown>\s*\};/);
    assert.match(cliDts, /export interface StartWorkspaceDevOptions\s*\{[\s\S]*?onEvent\?:/);
    assert.match(cliDts, /export interface WorkspaceDevHandle\s*\{[\s\S]*?skipped:\s*Array<\{\s*name:\s*string;\s*kind:\s*'frontend'\s*\|\s*'backend';\s*port:\s*number;\s*reason:\s*string\s*\}>;/);
    assert.match(cliDts, /export interface AffectedProjectsResult\s+extends\s+ChangedFilesResult\s*\{[\s\S]*?affectsAll:\s*boolean;[\s\S]*?touchedProjects:\s*string\[\];[\s\S]*?affectedProjects:\s*string\[\];/);
    assert.match(cliDts, /export interface WorkspaceLibImportsResult\s*\{[\s\S]*?browserImports:\s*Record<string,\s*string>;[\s\S]*?allLibImports:\s*Record<string,\s*string>;[\s\S]*?libsByImportPath:\s*Record<string,\s*WorkspaceProject>;/);
    assert.match(cliDts, /export interface DevServerHandle\s*\{[\s\S]*?getEffectiveResolveImports\(\):\s*Record<string,\s*string>;/);
  });
});
