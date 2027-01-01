import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DataSource, type DataSourceOptions } from '@nulweld/orm';
import { DEMO_ENTITIES } from './entities.ts';
import { isProductionPosture } from './env.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const DEFAULT_SQLITE_PATH = path.resolve(__dirname, './data/nulweld-demo.sqlite');

export interface DemoDbOptions {
  database?: string;
  synchronize?: boolean;
  /** Explicit opt-in to run `synchronize` in the production posture (throwaway databases only). */
  allowUnsafeProductionSync?: boolean;
  logging?: boolean;
}

/**
 * Resolve SQLite database target path (`:memory:` or absolute filesystem path).
 * Pure function — never creates directories as an import-time side effect.
 */
export function resolveDatabasePath(override?: string): string {
  const raw = override ?? process.env.DATABASE_PATH ?? DEFAULT_SQLITE_PATH;
  const trimmed = String(raw).trim() || ':memory:';
  if (trimmed === ':memory:') {
    return ':memory:';
  }
  return path.resolve(trimmed);
}

/**
 * Ensure the parent directory exists before opening a file-backed SQLite database.
 * No-op for `:memory:` databases.
 */
export function ensureDatabaseDirectory(dbPath: string): void {
  if (!dbPath || dbPath === ':memory:') return;
  fs.mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true });
}

/**
 * Build `@nulweld/orm` `DataSourceOptions` for the full-stack demo server.
 */
export function createDbOptions(opts: DemoDbOptions = {}): DataSourceOptions {
  const database = resolveDatabasePath(opts.database);
  const isMemory = database === ':memory:';
  return {
    type: 'sqlite',
    name: 'default',
    database,
    wal: !isMemory,
    foreignKeys: true,
    busyTimeoutMs: 5000,
    entities: DEMO_ENTITIES,
    synchronize: opts.synchronize ?? !isProductionPosture(),
    ...(opts.allowUnsafeProductionSync === true ? { allowUnsafeProductionSync: true } : {}),
    logging: opts.logging ?? false,
  };
}

/**
 * Factory for CLI ORM commands (`nulweld db:status`, `nulweld db:seed`, `nulweld db:generate`).
 */
export function createDemoDataSource(opts: DemoDbOptions = {}): DataSource {
  const dbOptions = createDbOptions(opts);
  if (typeof dbOptions.database === 'string') {
    ensureDatabaseDirectory(dbOptions.database);
  }
  return new DataSource(dbOptions);
}

export default createDemoDataSource;
