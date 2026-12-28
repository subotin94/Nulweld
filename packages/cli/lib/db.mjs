/**
 * ORM database CLI commands (`db:generate`, `db:migrate`, `db:revert`,
 * `db:status`, `db:seed`) for `@nulweld/cli`. Zero external dependencies.
 */

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { findWorkspaceRoot, isPathInside, resolveWorkspacePackageFile, validateSafeDiskPath } from './utils.mjs';
import {
  GLYPHS,
  createStyler,
  formatCard,
  formatDuration,
  formatTable,
  getNulweldVersion,
} from './terminal.mjs';

const DEFAULT_ORM_CONFIG_FILES = [
  'nulweld.orm.config.ts',
  'nulweld.orm.config.mjs',
  'nulweld.orm.config.js',
  'orm.config.ts',
  'orm.config.mjs',
  'orm.config.js',
  'data-source.ts',
  'data-source.mjs',
  'data-source.js',
];

const VALID_MIGRATION_FORMATS = new Set(['ts', 'js', 'mjs']);

let ormImportCounter = 0;

async function importFreshModule(filePath) {
  const url = `${pathToFileURL(path.resolve(filePath)).href}?resolve_cli=${Date.now()}_${++ormImportCounter}`;
  return import(url);
}

async function loadOrmPackage(workspaceRoot) {
  const ormEntry = resolveWorkspacePackageFile(workspaceRoot, 'orm', 'index.js');
  if (!fs.existsSync(ormEntry)) {
    throw new Error(`@nulweld/orm entry not found at: ${ormEntry}`);
  }
  return import(pathToFileURL(ormEntry).href);
}

function isDataSourceInstance(obj) {
  return Boolean(
    obj &&
    typeof obj === 'object' &&
    typeof obj.initialize === 'function' &&
    typeof obj.destroy === 'function' &&
    typeof obj.getRepository === 'function'
  );
}

async function discoverModuleFiles(dirPath) {
  if (!dirPath || !fs.existsSync(dirPath) || !fs.statSync(dirPath).isDirectory()) {
    return [];
  }
  const entries = fs.readdirSync(dirPath, { withFileTypes: true });
  return entries
    .filter((e) => {
      if (!e.isFile()) return false;
      const lower = e.name.toLowerCase();
      if (lower.endsWith('.d.ts') || lower.endsWith('.d.mts')) return false;
      return /\.(ts|mts|js|mjs)$/i.test(lower);
    })
    .map((e) => path.join(dirPath, e.name))
    .sort((a, b) => path.basename(a).localeCompare(path.basename(b)));
}

async function loadMigrationsFromDir(migrationsDir, containmentRoot = null) {
  const files = await discoverModuleFiles(migrationsDir);
  const loaded = [];
  for (const file of files) {
    if (containmentRoot && !validateSafeDiskPath(containmentRoot, file)) {
      throw new Error(`Refusing migration file escaping workspace root: ${file}`);
    }
    const mod = await importFreshModule(file);
    const stem = path.basename(file, path.extname(file));
    if (mod.default && typeof mod.default.up === 'function') {
      loaded.push({ name: mod.default.name || stem, ...mod.default });
    } else if (typeof mod.up === 'function') {
      loaded.push({ name: mod.name || stem, up: mod.up, down: mod.down, checksum: mod.checksum });
    } else {
      for (const val of Object.values(mod)) {
        if (val && typeof val === 'object' && typeof val.up === 'function') {
          loaded.push({ name: val.name || stem, ...val });
        }
      }
    }
  }
  return loaded;
}

async function loadSeedersFromDir(seedersDir, containmentRoot = null) {
  const files = await discoverModuleFiles(seedersDir);
  const loaded = [];
  for (const file of files) {
    if (containmentRoot && !validateSafeDiskPath(containmentRoot, file)) {
      throw new Error(`Refusing seeder file escaping workspace root: ${file}`);
    }
    const mod = await importFreshModule(file);
    const stem = path.basename(file, path.extname(file));
    if (Array.isArray(mod.default)) {
      loaded.push(...mod.default);
    } else if (mod.default && (typeof mod.default === 'function' || typeof mod.default.run === 'function')) {
      if (typeof mod.default === 'object' && !mod.default.name) {
        loaded.push({ name: stem, ...mod.default });
      } else {
        loaded.push(mod.default);
      }
    } else if (Array.isArray(mod.seeders)) {
      loaded.push(...mod.seeders);
    } else if (typeof mod.run === 'function') {
      loaded.push({ name: mod.name || stem, once: Boolean(mod.once), run: mod.run });
    } else {
      for (const [exportKey, val] of Object.entries(mod)) {
        if (val && typeof val === 'object' && typeof val.run === 'function') {
          loaded.push({ name: val.name || exportKey || stem, ...val });
        }
      }
    }
  }
  return loaded;
}

async function loadOrmConfig({
  config = null,
  cwd = process.cwd(),
  workspaceRoot = null,
  loadMigrations = true,
  loadSeeders = true,
} = {}) {
  const resolvedCwd = path.resolve(cwd);
  const resolvedWsRoot = workspaceRoot ? path.resolve(workspaceRoot) : null;
  const containmentRoot =
    resolvedWsRoot && isPathInside(resolvedWsRoot, resolvedCwd)
      ? resolvedWsRoot
      : resolvedWsRoot
        ? resolvedCwd
        : null;

  let configPath = null;
  if (config) {
    configPath = path.resolve(resolvedCwd, config);
    if (containmentRoot && !validateSafeDiskPath(containmentRoot, configPath)) {
      throw new Error(`Refusing ORM config path escaping workspace root: ${config}`);
    }
    if (!fs.existsSync(configPath) || !fs.statSync(configPath).isFile()) {
      throw new Error(`ORM config file does not exist: ${configPath}`);
    }
  } else {
    for (const candidate of DEFAULT_ORM_CONFIG_FILES) {
      const full = path.resolve(resolvedCwd, candidate);
      if (containmentRoot && !validateSafeDiskPath(containmentRoot, full)) {
        continue;
      }
      if (fs.existsSync(full) && fs.statSync(full).isFile()) {
        configPath = full;
        break;
      }
    }
  }

  if (!configPath) {
    throw new Error(
      `No ORM config file found in ${cwd}. Pass --config <file> or create nulweld.orm.config.ts / data-source.ts.`
    );
  }

  const configDir = path.dirname(configPath);
  const rootDir = resolvedWsRoot || findWorkspaceRoot(configDir);
  const registerPath = resolveWorkspacePackageFile(rootDir, 'server', 'register.mjs');
  if (registerPath && fs.existsSync(registerPath)) {
    await import(pathToFileURL(registerPath).href);
  }
  const orm = await loadOrmPackage(rootDir);
  const mod = await importFreshModule(configPath);

  let exported = mod.default !== undefined ? mod.default : mod;
  if (typeof exported === 'function' && !isDataSourceInstance(exported)) {
    exported = await exported({ cwd, configDir, orm });
  }

  let dataSource = null;
  let meta = {};

  if (isDataSourceInstance(exported)) {
    dataSource = exported;
    meta = {
      migrationsDir: mod.migrationsDir,
      snapshotPath: mod.snapshotPath,
      seedersDir: mod.seedersDir,
      migrations: mod.migrations,
      seeders: mod.seeders,
      entities: mod.entities,
    };
  } else if (exported && typeof exported === 'object') {
    meta = { ...mod, ...exported };
    if (isDataSourceInstance(meta.dataSource)) {
      dataSource = meta.dataSource;
    } else if (typeof meta.createDataSource === 'function') {
      dataSource = await meta.createDataSource();
    } else if (meta.type || meta.driver || meta.database) {
      dataSource = new orm.DataSource(meta);
    }
  }

  if (!dataSource) {
    throw new Error(
      `ORM config "${configPath}" must export a DataSource instance, DataSource options, or { dataSource }.`
    );
  }

  const resolveRel = (val, fallback) => {
    if (!val) return fallback;
    return path.isAbsolute(val) ? val : path.resolve(configDir, val);
  };

  const migrationsDir = resolveRel(meta.migrationsDir, path.join(configDir, 'migrations'));
  const snapshotPath = resolveRel(meta.snapshotPath, path.join(configDir, '.nulweld-orm-snapshot.json'));
  const seedersDir = resolveRel(meta.seedersDir, path.join(configDir, 'seeders'));
  if (containmentRoot) {
    if (!validateSafeDiskPath(containmentRoot, migrationsDir)) {
      throw new Error(`Refusing migrationsDir escaping workspace root: ${migrationsDir}`);
    }
    if (!validateSafeDiskPath(containmentRoot, snapshotPath)) {
      throw new Error(`Refusing snapshotPath escaping workspace root: ${snapshotPath}`);
    }
    if (!validateSafeDiskPath(containmentRoot, seedersDir)) {
      throw new Error(`Refusing seedersDir escaping workspace root: ${seedersDir}`);
    }
  }
  const entities = Array.isArray(meta.entities) ? meta.entities : dataSource.entities || [];

  const migrations = [];
  if (loadMigrations) {
    const inlineMigrations = Array.isArray(meta.migrations)
      ? meta.migrations
      : Array.isArray(dataSource.migrations)
        ? dataSource.migrations
        : [];
    const dirMigrations = await loadMigrationsFromDir(migrationsDir, containmentRoot);
    const seenMigNames = new Set();
    for (const m of [...inlineMigrations, ...dirMigrations]) {
      if (!m || !m.name || seenMigNames.has(m.name)) continue;
      seenMigNames.add(m.name);
      migrations.push(m);
    }
    migrations.sort((a, b) => String(a.name).localeCompare(String(b.name)));
  }

  let seeders = [];
  if (loadSeeders) {
    const inlineSeeders = Array.isArray(meta.seeders) ? meta.seeders : [];
    const dirSeeders = await loadSeedersFromDir(seedersDir, containmentRoot);
    seeders = [...inlineSeeders, ...dirSeeders];
  }

  return {
    orm,
    configPath,
    configDir,
    dataSource,
    entities,
    migrations,
    migrationsDir,
    snapshotPath,
    seeders,
    seedersDir,
    wasAlreadyInitialized: Boolean(dataSource.isInitialized),
  };
}

export async function dbGenerate({
  name,
  config = null,
  fromDb = false,
  out = null,
  snapshot = null,
  format = 'ts',
  cwd = process.cwd(),
  workspaceRoot = null,
  silent = false,
} = {}) {
  if (!name) {
    throw new Error('Missing migration name. Usage: nulweld db:generate <name> [--config <file>] [--from-db]');
  }
  const normalizedFormat = typeof format === 'string' ? format.trim().toLowerCase() : '';
  if (!VALID_MIGRATION_FORMATS.has(normalizedFormat)) {
    throw new Error(`Invalid --format value "${format}": expected one of ts, js, mjs.`);
  }
  const ctx = await loadOrmConfig({
    config,
    cwd,
    workspaceRoot,
    loadMigrations: false,
    loadSeeders: false,
  });
  const outputDir = out ? path.resolve(cwd, out) : ctx.migrationsDir;
  const snapshotPath = snapshot ? path.resolve(cwd, snapshot) : ctx.snapshotPath;
  const resolvedCwd = path.resolve(cwd);
  const resolvedWsRoot = workspaceRoot ? path.resolve(workspaceRoot) : null;
  const containmentRoot =
    resolvedWsRoot && isPathInside(resolvedWsRoot, resolvedCwd)
      ? resolvedWsRoot
      : resolvedWsRoot
        ? resolvedCwd
        : ctx.configDir;
  if (!validateSafeDiskPath(containmentRoot, outputDir)) {
    throw new Error(`Refusing --out directory escaping workspace root: ${out || outputDir}`);
  }
  if (!validateSafeDiskPath(containmentRoot, snapshotPath)) {
    throw new Error(`Refusing --snapshot path escaping workspace root: ${snapshot || snapshotPath}`);
  }

  try {
    if (fromDb && !ctx.dataSource.isInitialized) {
      await ctx.dataSource.initialize();
    }

    const result = await ctx.orm.generateMigration({
      name,
      dataSource: ctx.dataSource,
      entities: ctx.entities,
      fromDb: Boolean(fromDb),
      snapshotPath,
      outputDir,
      format: normalizedFormat,
    });

    if (!silent) {
      const c = createStyler();
      if (result.hasChanges) {
        console.log(
          '\n' +
            formatCard({
              title: `NULWELD v${getNulweldVersion()}`,
              subtitle: 'db:generate',
              lines: [
                '',
                `  ${c.green(GLYPHS.ok)} ${c.bold('Generated migration')}`,
                `  ${c.dim('File'.padEnd(11))} ${c.cyan(result.filePath)}`,
                `  ${c.dim('Snapshot'.padEnd(11))} ${c.dim(snapshotPath)}`,
                '',
              ],
            }) +
            '\n',
        );
      } else {
        console.log(`\n  ${c.cyan(GLYPHS.info)} No schema changes detected ${c.dim('(snapshot up to date)')}\n`);
      }
    }

    return { ...result, outputDir, snapshotPath };
  } finally {
    if (!ctx.wasAlreadyInitialized && ctx.dataSource.isInitialized) {
      await ctx.dataSource.destroy();
    }
  }
}

export async function dbMigrate({
  config = null,
  to = undefined,
  cwd = process.cwd(),
  workspaceRoot = null,
  silent = false,
} = {}) {
  const ctx = await loadOrmConfig({
    config,
    cwd,
    workspaceRoot,
    loadMigrations: true,
    loadSeeders: false,
  });
  try {
    if (!ctx.dataSource.isInitialized) {
      await ctx.dataSource.initialize();
    }

    const runner = new ctx.orm.MigrationRunner(ctx.dataSource, ctx.migrations);
    const result = await runner.up({ to });

    if (!silent) {
      const c = createStyler();
      if (result.applied.length === 0) {
        console.log(`\n  ${c.green(GLYPHS.ok)} All migrations are up to date ${c.dim('(0 pending)')}\n`);
      } else {
        console.log(`\n  ${c.green(GLYPHS.ok)} Applied ${c.bold(String(result.applied.length))} migration${result.applied.length === 1 ? '' : 's'}:`);
        for (const m of result.applied) {
          console.log(`    ${c.green('+')} ${c.white(m.name)} ${c.dim(`(${formatDuration(m.executionMs)})`)}`);
        }
        console.log('');
      }
    }

    return result;
  } finally {
    if (!ctx.wasAlreadyInitialized && ctx.dataSource.isInitialized) {
      await ctx.dataSource.destroy();
    }
  }
}

export async function dbRevert({
  config = null,
  steps = 1,
  cwd = process.cwd(),
  workspaceRoot = null,
  silent = false,
} = {}) {
  const parsedSteps = typeof steps === 'number' ? steps : Number(String(steps).trim());
  if (!Number.isInteger(parsedSteps) || parsedSteps < 1) {
    throw new Error(`Invalid --steps value "${steps}": expected a positive integer (>= 1).`);
  }

  const ctx = await loadOrmConfig({
    config,
    cwd,
    workspaceRoot,
    loadMigrations: true,
    loadSeeders: false,
  });
  try {
    if (!ctx.dataSource.isInitialized) {
      await ctx.dataSource.initialize();
    }

    const runner = new ctx.orm.MigrationRunner(ctx.dataSource, ctx.migrations);
    const result = await runner.down({ steps: parsedSteps });

    if (!silent) {
      const c = createStyler();
      if (result.reverted.length === 0) {
        console.log(`\n  ${c.cyan(GLYPHS.info)} No applied migrations to revert.\n`);
      } else {
        console.log(`\n  ${c.yellow(GLYPHS.warn)} Reverted ${c.bold(String(result.reverted.length))} migration${result.reverted.length === 1 ? '' : 's'}:`);
        for (const m of result.reverted) {
          console.log(`    ${c.yellow('-')} ${c.white(m.name)} ${c.dim(`(${formatDuration(m.executionMs)})`)}`);
        }
        console.log('');
      }
    }

    return result;
  } finally {
    if (!ctx.wasAlreadyInitialized && ctx.dataSource.isInitialized) {
      await ctx.dataSource.destroy();
    }
  }
}

export async function dbStatus({
  config = null,
  cwd = process.cwd(),
  workspaceRoot = null,
  silent = false,
} = {}) {
  const ctx = await loadOrmConfig({
    config,
    cwd,
    workspaceRoot,
    loadMigrations: true,
    loadSeeders: false,
  });
  try {
    if (!ctx.dataSource.isInitialized) {
      await ctx.dataSource.initialize();
    }

    const runner = new ctx.orm.MigrationRunner(ctx.dataSource, ctx.migrations);
    const result = await runner.status();

    if (!silent) {
      const c = createStyler();
      const rows = [
        ...result.applied.map((m) => [c.green(`${GLYPHS.ok} applied`), c.white(m.name), c.dim(String(m.appliedAt || ''))]),
        ...result.pending.map((m) => [c.yellow(`${GLYPHS.step} pending`), c.white(m.name), c.dim('—')]),
      ];
      console.log('');
      if (rows.length > 0) {
        console.log(formatTable(['Status', 'Migration', 'Applied At'], rows));
      } else {
        console.log(`  ${c.dim('No migrations found.')}`);
      }
      console.log(`\n  ${c.dim(`Applied: ${result.applied.length} · Pending: ${result.pending.length}`)}\n`);
    }

    return result;
  } finally {
    if (!ctx.wasAlreadyInitialized && ctx.dataSource.isInitialized) {
      await ctx.dataSource.destroy();
    }
  }
}

export async function dbSeed({
  name = null,
  config = null,
  cwd = process.cwd(),
  workspaceRoot = null,
  silent = false,
} = {}) {
  const ctx = await loadOrmConfig({
    config,
    cwd,
    workspaceRoot,
    loadMigrations: false,
    loadSeeders: true,
  });
  try {
    if (!ctx.dataSource.isInitialized) {
      await ctx.dataSource.initialize();
    }

    if (name) {
      const availableNames = ctx.seeders.map((s, i) => {
        if (typeof s === 'function') return s.name || `seeder_${i + 1}`;
        return s?.name || `seeder_${i + 1}`;
      });
      if (!availableNames.includes(name)) {
        const avail = availableNames.length > 0 ? availableNames.join(', ') : '(none)';
        throw new Error(`Seeder "${name}" not found. Available seeders: ${avail}`);
      }
    }

    const result = await ctx.orm.runSeeders(ctx.dataSource, ctx.seeders, {
      only: name ? [name] : undefined,
    });

    if (!silent) {
      const c = createStyler();
      console.log(
        '\n' +
          formatCard({
            title: `NULWELD v${getNulweldVersion()}`,
            subtitle: 'db:seed',
            lines: [
              '',
              `  ${c.green(GLYPHS.ok)} ${c.dim('Executed:')} ${result.executed.length ? c.white(result.executed.join(', ')) : c.dim('(none)')}`,
              ...(result.skipped.length > 0
                ? [`  ${c.dim(`${GLYPHS.info} Skipped:  ${result.skipped.join(', ')}`)}`]
                : []),
              '',
            ],
          }) +
          '\n',
      );
    }

    return result;
  } finally {
    if (!ctx.wasAlreadyInitialized && ctx.dataSource.isInitialized) {
      await ctx.dataSource.destroy();
    }
  }
}
