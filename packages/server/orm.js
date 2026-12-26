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

/**
 * Attempt eager load of `@nulweld/orm` via relative intra-repo path so `DataSource`,
 * `EntityManager`, and `getRepositoryToken` match the exact symbols/classes imported by apps.
 * Falls back gracefully if `@nulweld/orm` is not installed.
 * @type {any}
 */
let cachedOrmPeer = null;
try {
  cachedOrmPeer = await import('../orm/index.js');
} catch {
  cachedOrmPeer = null;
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
  } catch (err) {
    throw new Error(
      `OrmModule requires @nulweld/orm ("../orm/index.js") to be available: ${/** @type {Error} */ (err)?.message || err}`
    );
  }
}

/**
 * Resolve a repository injection token matching `@nulweld/orm`'s `getRepositoryToken(entity)`.
 * @param {any} entity
 * @returns {symbol | string}
 */
export function getOrmRepositoryToken(entity) {
  if (cachedOrmPeer && typeof cachedOrmPeer.getRepositoryToken === 'function') {
    return cachedOrmPeer.getRepositoryToken(entity);
  }
  const name = typeof entity === 'function'
    ? entity.name
    : (entity?.name || entity?.table || String(entity));
  return Symbol.for(`nulweld.orm.repository:${name}`);
}

/**
 * Lifecycle manager closing the `DataSource` pool cleanly during `onModuleDestroy()`
 * (in reverse topological order after services & controllers stop).
 */
class OrmLifecycleManager {
  /** @param {any} dataSource */
  constructor(dataSource) {
    this.dataSource = dataSource;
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
 * Build or initialize a `DataSource` from `OrmModule.forRoot` options.
 * @param {any} options
 * @returns {Promise<any>}
 */
async function initializeDataSource(options) {
  let ds = options?.dataSource || null;
  if (!ds) {
    const orm = await ensureOrmPeer();
    const DataSourceCtor = options?.DataSourceClass || orm.DataSource;
    if (typeof DataSourceCtor !== 'function') {
      throw new Error('OrmModule: @nulweld/orm does not export a DataSource constructor.');
    }
    ds = new DataSourceCtor(options);
  }

  if (options?.autoInitialize !== false && !ds.isInitialized && typeof ds.initialize === 'function') {
    await ds.initialize();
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
   *   dataSource?: any,
   *   DataSourceClass?: any,
   *   autoInitialize?: boolean,
   *   global?: boolean,
   * }} options
   */
  forRoot(options = {}) {
    const isGlobal = options.global ?? true;
    const DataSourceCtor = options.DataSourceClass || options.dataSource?.constructor || cachedOrmPeer?.DataSource || null;
    const EntityManagerCtor = cachedOrmPeer?.EntityManager || null;

    /** @type {any[]} */
    const providers = [
      { provide: ORM_OPTIONS, useValue: options },
      {
        provide: DATA_SOURCE_TOKEN,
        useFactory: () => initializeDataSource(options),
      },
      {
        provide: ENTITY_MANAGER_TOKEN,
        inject: [DATA_SOURCE_TOKEN],
        useFactory: (ds) => ds.manager,
      },
      {
        provide: OrmLifecycleManager,
        inject: [DATA_SOURCE_TOKEN],
        useFactory: (ds) => new OrmLifecycleManager(ds),
      },
    ];

    /** @type {any[]} */
    const exportsList = [ORM_OPTIONS, DATA_SOURCE_TOKEN, ENTITY_MANAGER_TOKEN];

    if (DataSourceCtor) {
      providers.push({
        provide: DataSourceCtor,
        useExisting: DATA_SOURCE_TOKEN,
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

    // Also register repositories for any entities declared directly in forRoot({ entities })
    if (Array.isArray(options.entities)) {
      for (const entity of options.entities) {
        const repoToken = getOrmRepositoryToken(entity);
        providers.push({
          provide: repoToken,
          inject: [DATA_SOURCE_TOKEN],
          useFactory: (ds) => ds.getRepository(entity),
        });
        exportsList.push(repoToken);
      }
    }

    return {
      module: defineModule({ name: 'OrmModule', global: isGlobal }),
      global: isGlobal,
      providers,
      exports: exportsList,
    };
  },

  /**
   * Asynchronously configure `OrmModule` using injected services (e.g. `ConfigService`).
   * @param {{
   *   imports?: any[],
   *   inject?: any[],
   *   useFactory: (...args: any[]) => Record<string, any> | Promise<Record<string, any>>,
   *   DataSourceClass?: any,
   *   global?: boolean,
   * }} asyncOptions
   */
  forRootAsync(asyncOptions) {
    const isGlobal = asyncOptions.global ?? true;
    const DataSourceCtor = asyncOptions.DataSourceClass || cachedOrmPeer?.DataSource || null;
    const EntityManagerCtor = cachedOrmPeer?.EntityManager || null;

    /** @type {any[]} */
    const providers = [
      {
        provide: ORM_OPTIONS,
        inject: asyncOptions.inject || [],
        useFactory: asyncOptions.useFactory,
      },
      {
        provide: DATA_SOURCE_TOKEN,
        inject: [ORM_OPTIONS],
        useFactory: (opts) => initializeDataSource(opts || {}),
      },
      {
        provide: ENTITY_MANAGER_TOKEN,
        inject: [DATA_SOURCE_TOKEN],
        useFactory: (ds) => ds.manager,
      },
      {
        provide: OrmLifecycleManager,
        inject: [DATA_SOURCE_TOKEN],
        useFactory: (ds) => new OrmLifecycleManager(ds),
      },
    ];

    /** @type {any[]} */
    const exportsList = [ORM_OPTIONS, DATA_SOURCE_TOKEN, ENTITY_MANAGER_TOKEN];

    if (DataSourceCtor) {
      providers.push({ provide: DataSourceCtor, useExisting: DATA_SOURCE_TOKEN });
      exportsList.push(DataSourceCtor);
    }
    if (EntityManagerCtor) {
      providers.push({ provide: EntityManagerCtor, useExisting: ENTITY_MANAGER_TOKEN });
      exportsList.push(EntityManagerCtor);
    }

    return {
      module: defineModule({ name: 'OrmModule', global: isGlobal }),
      global: isGlobal,
      imports: asyncOptions.imports || [],
      providers,
      exports: exportsList,
    };
  },

  /**
   * Register entity repositories (`getRepositoryToken(Entity)`) scoped to a feature module.
   * @param {any[]} entities
   */
  forFeature(entities = []) {
    const list = Array.isArray(entities) ? entities : [entities];
    /** @type {any[]} */
    const providers = [];
    /** @type {any[]} */
    const exportsList = [];

    for (const entity of list) {
      const repoToken = getOrmRepositoryToken(entity);
      providers.push({
        provide: repoToken,
        inject: [DATA_SOURCE_TOKEN],
        useFactory: (ds) => {
          if (typeof ds.registerEntity === 'function') {
            ds.registerEntity(entity);
          }
          return ds.getRepository(entity);
        },
      });
      exportsList.push(repoToken);
    }

    return {
      module: defineModule({
        name: `OrmFeatureModule(${list.map((e) => e?.name || 'Entity').join(',')})`,
      }),
      providers,
      exports: exportsList,
    };
  },
};
