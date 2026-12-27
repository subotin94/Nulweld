// @ts-check
/**
 * `OrmModule` (`forRoot` / `forRootAsync` / `forFeature`) integrating `@nulweld/orm`
 * (`DataSource`, `EntityManager`, `Repository<T>`, `getRepositoryToken`) with
 * `@nulweld/server` DI & graceful shutdown lifecycle.
 * Zero external dependencies (`@nulweld/orm` is an optional peer dependency).
 */

import { createToken } from './di.js';
import { defineModule } from './module.js';

export const ORM_OPTIONS = createToken('ORM_OPTIONS');
export const DATA_SOURCE_TOKEN = createToken('DATA_SOURCE');
export const ENTITY_MANAGER_TOKEN = createToken('ENTITY_MANAGER');

const ORM_BARE_SPECIFIER = '@nulweld/orm';

/**
 * Attempt eager load of `@nulweld/orm` via relative intra-repo path (with bare `@nulweld/orm`
 * fallback for standalone installs) so `DataSource`, `EntityManager`, and `getRepositoryToken`
 * match the exact symbols/classes imported by apps.
 * @type {any}
 */
let cachedOrmPeer = null;
try {
  cachedOrmPeer = await import('../orm/index.js');
} catch {
  try {
    cachedOrmPeer = await import(ORM_BARE_SPECIFIER);
  } catch {
    cachedOrmPeer = null;
  }
}

/**
 * Ensure `@nulweld/orm` is loaded (supports lazy retry if loaded later).
 * @returns {Promise<any>}
 */
async function ensureOrmPeer() {
  if (cachedOrmPeer) return cachedOrmPeer;
  try {
    cachedOrmPeer = await import('../orm/index.js');
    return cachedOrmPeer;
  } catch {
    try {
      cachedOrmPeer = await import(ORM_BARE_SPECIFIER);
      return cachedOrmPeer;
    } catch (err) {
      throw new Error(
        `OrmModule requires @nulweld/orm to be available: ${/** @type {Error} */ (err)?.message || err}`
      );
    }
  }
}

/**
 * Resolve a named DataSource DI token (`DATA_SOURCE_TOKEN` for `'default'`, or scoped symbol otherwise).
 * @param {string} [dataSourceName='default']
 * @returns {symbol}
 */
function resolveDataSourceToken(dataSourceName = 'default') {
  if (!dataSourceName || dataSourceName === 'default') return DATA_SOURCE_TOKEN;
  return Symbol.for(`nulweld.orm.dataSource:${dataSourceName}`);
}

/**
 * Resolve a repository injection token matching `@nulweld/orm`'s `getRepositoryToken(entity, dataSourceName)`.
 * @param {any} entity
 * @param {string} [dataSourceName='default']
 * @returns {symbol | string}
 */
export function getOrmRepositoryToken(entity, dataSourceName = 'default') {
  if (cachedOrmPeer && typeof cachedOrmPeer.getRepositoryToken === 'function') {
    return cachedOrmPeer.getRepositoryToken(entity, dataSourceName);
  }
  const name = typeof entity === 'function'
    ? entity.name
    : (entity?.name || entity?.table || String(entity));
  return Symbol.for(`nulweld.orm.repository:${dataSourceName}:${name}`);
}

/**
 * Lifecycle manager initializing/synchronizing the `DataSource` during `onModuleInit()`
 * (after all `OrmModule.forFeature()` entities have registered) and closing the pool
 * cleanly during `onModuleDestroy()` in reverse topological order.
 */
class OrmLifecycleManager {
  /**
   * @param {any} dataSource
   * @param {any} [options]
   */
  constructor(dataSource, options = {}) {
    this.dataSource = dataSource;
    this.options = options || {};
  }

  async onModuleInit() {
    if (!this.dataSource) return;
    if (
      this.options.autoInitialize !== false &&
      !this.dataSource.isInitialized &&
      typeof this.dataSource.initialize === 'function'
    ) {
      await this.dataSource.initialize();
    }
  }

  async onModuleDestroy() {
    if (!this.dataSource) return;
    if (typeof this.dataSource.destroy === 'function') {
      await this.dataSource.destroy();
    } else if (typeof this.dataSource.close === 'function') {
      await this.dataSource.close();
    }
  }
}

/**
 * Build a `DataSource` instance from `OrmModule.forRoot` options without running
 * `initialize()`/`synchronize()` yet (deferred to `OrmLifecycleManager.onModuleInit()`
 * so `OrmModule.forFeature()` entities are registered before schema synchronization).
 * @param {any} options
 * @returns {Promise<any>}
 */
async function createDataSourceInstance(options) {
  let ds = options?.dataSource || null;
  if (!ds) {
    const orm = await ensureOrmPeer();
    const DataSourceCtor = options?.DataSourceClass || orm.DataSource;
    if (typeof DataSourceCtor !== 'function') {
      throw new Error('OrmModule: @nulweld/orm does not export a DataSource constructor.');
    }
    ds = new DataSourceCtor(options);
  }
  return ds;
}

/**
 * NestJS-style `OrmModule` (`forRoot`, `forRootAsync`, `forFeature`).
 */
export const OrmModule = {
  /**
   * Configure and initialize a root `@nulweld/orm` `DataSource` for the application.
   * @param {Record<string, any> & {
   *   name?: string,
   *   dataSource?: any,
   *   DataSourceClass?: any,
   *   autoInitialize?: boolean,
   *   global?: boolean,
   * }} options
   */
  forRoot(options = {}) {
    const isGlobal = options.global ?? true;
    const dataSourceName = options.name || options.dataSource?.name || 'default';
    const dsToken = resolveDataSourceToken(dataSourceName);
    const isDefault = dsToken === DATA_SOURCE_TOKEN;
    const DataSourceCtor = options.DataSourceClass || options.dataSource?.constructor || cachedOrmPeer?.DataSource || null;
    const EntityManagerCtor = cachedOrmPeer?.EntityManager || null;
    const lifecycleToken = isDefault ? OrmLifecycleManager : createToken(`OrmLifecycleManager:${dataSourceName}`);

    /** @type {any[]} */
    const providers = [
      { provide: ORM_OPTIONS, useValue: options },
      {
        provide: dsToken,
        useFactory: () => createDataSourceInstance(options),
      },
      {
        provide: lifecycleToken,
        inject: [dsToken],
        useFactory: (ds) => new OrmLifecycleManager(ds, options),
      },
    ];

    /** @type {any[]} */
    const exportsList = [ORM_OPTIONS, dsToken];

    if (isDefault) {
      providers.push({
        provide: ENTITY_MANAGER_TOKEN,
        inject: [dsToken],
        useFactory: (ds) => ds.manager,
      });
      exportsList.push(ENTITY_MANAGER_TOKEN);

      if (DataSourceCtor) {
        providers.push({
          provide: DataSourceCtor,
          useExisting: dsToken,
        });
        exportsList.push(DataSourceCtor);
      }

      if (EntityManagerCtor) {
        providers.push({
          provide: EntityManagerCtor,
          useExisting: ENTITY_MANAGER_TOKEN,
        });
        exportsList.push(EntityManagerCtor);
      }
    }

    // Also register repositories for any entities declared directly in forRoot({ entities })
    if (Array.isArray(options.entities)) {
      for (const entity of options.entities) {
        const repoToken = getOrmRepositoryToken(entity, dataSourceName);
        providers.push({
          provide: repoToken,
          inject: [dsToken],
          useFactory: (ds) => ds.getRepository(entity),
        });
        exportsList.push(repoToken);
      }
    }

    return {
      module: defineModule({
        name: isDefault ? 'OrmModule' : `OrmModule(${dataSourceName})`,
        global: isGlobal,
      }),
      global: isGlobal,
      providers,
      exports: exportsList,
    };
  },

  /**
   * Asynchronously configure `OrmModule` using injected services (e.g. `ConfigService`).
   * @param {{
   *   name?: string,
   *   imports?: any[],
   *   inject?: any[],
   *   useFactory: (...args: any[]) => Record<string, any> | Promise<Record<string, any>>,
   *   DataSourceClass?: any,
   *   global?: boolean,
   * }} asyncOptions
   */
  forRootAsync(asyncOptions) {
    const isGlobal = asyncOptions.global ?? true;
    const dataSourceName = asyncOptions.name || 'default';
    const dsToken = resolveDataSourceToken(dataSourceName);
    const isDefault = dsToken === DATA_SOURCE_TOKEN;
    const DataSourceCtor = asyncOptions.DataSourceClass || cachedOrmPeer?.DataSource || null;
    const EntityManagerCtor = cachedOrmPeer?.EntityManager || null;
    const lifecycleToken = isDefault ? OrmLifecycleManager : createToken(`OrmLifecycleManager:${dataSourceName}`);

    /** @type {any[]} */
    const providers = [
      {
        provide: ORM_OPTIONS,
        inject: asyncOptions.inject || [],
        useFactory: asyncOptions.useFactory,
      },
      {
        provide: dsToken,
        inject: [ORM_OPTIONS],
        useFactory: (opts) => createDataSourceInstance(opts || {}),
      },
      {
        provide: lifecycleToken,
        inject: [dsToken, ORM_OPTIONS],
        useFactory: (ds, opts) => new OrmLifecycleManager(ds, opts || {}),
      },
    ];

    /** @type {any[]} */
    const exportsList = [ORM_OPTIONS, dsToken];

    if (isDefault) {
      providers.push({
        provide: ENTITY_MANAGER_TOKEN,
        inject: [dsToken],
        useFactory: (ds) => ds.manager,
      });
      exportsList.push(ENTITY_MANAGER_TOKEN);

      if (DataSourceCtor) {
        providers.push({ provide: DataSourceCtor, useExisting: dsToken });
        exportsList.push(DataSourceCtor);
      }
      if (EntityManagerCtor) {
        providers.push({ provide: EntityManagerCtor, useExisting: ENTITY_MANAGER_TOKEN });
        exportsList.push(EntityManagerCtor);
      }
    }

    return {
      module: defineModule({
        name: isDefault ? 'OrmModule' : `OrmModule(${dataSourceName})`,
        global: isGlobal,
      }),
      global: isGlobal,
      imports: asyncOptions.imports || [],
      providers,
      exports: exportsList,
    };
  },

  /**
   * Register entity repositories (`getRepositoryToken(Entity, dataSourceName)`) scoped to a feature module.
   * Optionally accepts a `dataSource` instance, a `dataSourceName` string, or `{ dataSource?, dataSourceName?, imports? }`.
   * @param {any[]} entities
   * @param {string | Record<string, any>} [dataSourceOrOptions]
   */
  forFeature(entities = [], dataSourceOrOptions = undefined) {
    const list = Array.isArray(entities) ? entities : [entities];
    let explicitDataSource = null;
    let dataSourceName = 'default';
    /** @type {any[]} */
    let extraImports = [];

    if (typeof dataSourceOrOptions === 'string') {
      dataSourceName = dataSourceOrOptions;
    } else if (dataSourceOrOptions && typeof dataSourceOrOptions === 'object') {
      if (typeof dataSourceOrOptions.getRepository === 'function') {
        explicitDataSource = dataSourceOrOptions;
        dataSourceName = dataSourceOrOptions.name || 'default';
      } else {
        explicitDataSource = dataSourceOrOptions.dataSource || null;
        dataSourceName = dataSourceOrOptions.dataSourceName || dataSourceOrOptions.name || explicitDataSource?.name || 'default';
        if (Array.isArray(dataSourceOrOptions.imports)) {
          extraImports = [...dataSourceOrOptions.imports];
        }
      }
    }

    const dsToken = resolveDataSourceToken(dataSourceName);

    /** @type {any[]} */
    const providers = [];
    /** @type {any[]} */
    const exportsList = [];

    for (const entity of list) {
      const repoToken = getOrmRepositoryToken(entity, dataSourceName);
      providers.push(
        explicitDataSource
          ? {
              provide: repoToken,
              useFactory: () => {
                if (typeof explicitDataSource.registerEntity === 'function') {
                  explicitDataSource.registerEntity(entity);
                }
                return explicitDataSource.getRepository(entity);
              },
            }
          : {
              provide: repoToken,
              inject: [dsToken],
              useFactory: (ds) => {
                if (typeof ds.registerEntity === 'function') {
                  ds.registerEntity(entity);
                }
                return ds.getRepository(entity);
              },
            }
      );
      exportsList.push(repoToken);
    }

    return {
      module: defineModule({
        name: `OrmFeatureModule(${list.map((e) => e?.name || 'Entity').join(',')})`,
      }),
      ...(extraImports.length > 0 ? { imports: extraImports } : {}),
      providers,
      exports: exportsList,
    };
  },
};
