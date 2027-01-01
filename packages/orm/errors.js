// @ts-check

/**
 * Base error class for all @nulweld/orm errors.
 */
export class OrmError extends Error {
  /**
   * @param {string} message
   * @param {{ code?: string, status?: number, cause?: unknown, details?: Record<string, unknown> }} [options]
   */
  constructor(message, options = {}) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'OrmError';
    this.code = options.code ?? 'ORM_ERROR';
    this.status = options.status ?? 500;
    if (options.details) {
      this.details = options.details;
    }
  }
}

/**
 * Thrown by findOneOrFail when no matching entity exists.
 */
export class EntityNotFoundError extends OrmError {
  /**
   * @param {string} entityName
   * @param {unknown} [criteria]
   */
  constructor(entityName, criteria) {
    super(`Entity "${entityName}" was not found.`, {
      code: 'ENTITY_NOT_FOUND',
      status: 404,
      details: criteria !== undefined ? { entityName, criteria } : { entityName },
    });
    this.name = 'EntityNotFoundError';
    this.entityName = entityName;
    this.criteria = criteria;
  }
}

/**
 * Thrown when an optimistic locking version check fails (maps to HTTP 409 Conflict).
 */
export class OptimisticLockError extends OrmError {
  /**
   * @param {string} entityName
   * @param {number} expectedVersion
   * @param {number | null} [actualVersion]
   */
  constructor(entityName, expectedVersion, actualVersion = null) {
    const suffix = actualVersion !== null ? ` (actual version: ${actualVersion})` : '';
    super(
      `Optimistic lock version mismatch on "${entityName}": expected version ${expectedVersion}${suffix}.`,
      {
        code: 'OPTIMISTIC_LOCK_ERROR',
        status: 409,
        details: { entityName, expectedVersion, actualVersion },
      }
    );
    this.name = 'OptimisticLockError';
    this.entityName = entityName;
    this.expectedVersion = expectedVersion;
    this.actualVersion = actualVersion;
  }
}

/**
 * Thrown when a database query fails.
 */
export class QueryError extends OrmError {
  /**
   * @param {string} message
   * @param {{ sql?: string, params?: unknown[], cause?: unknown }} [options]
   */
  constructor(message, options = {}) {
    super(message, {
      code: 'QUERY_ERROR',
      status: 500,
      cause: options.cause,
      details: { sql: options.sql },
    });
    this.name = 'QueryError';
    this.sql = options.sql ?? '';
    this.params = options.params ?? [];
  }
}

/**
 * Thrown when a migration fails validation, checksum, locking, or execution.
 */
export class MigrationError extends OrmError {
  /**
   * @param {string} message
   * @param {{ migrationName?: string, cause?: unknown }} [options]
   */
  constructor(message, options = {}) {
    super(message, {
      code: 'MIGRATION_ERROR',
      status: 500,
      cause: options.cause,
      details: options.migrationName ? { migrationName: options.migrationName } : undefined,
    });
    this.name = 'MigrationError';
    this.migrationName = options.migrationName ?? null;
  }
}

/**
 * Thrown on invalid transaction lifecycle operations.
 */
export class TransactionError extends OrmError {
  /**
   * @param {string} message
   * @param {{ cause?: unknown }} [options]
   */
  constructor(message, options = {}) {
    super(message, {
      code: 'TRANSACTION_ERROR',
      status: 500,
      cause: options.cause,
    });
    this.name = 'TransactionError';
  }
}

/**
 * Thrown when an automatic query scope (such as a fail-closed tenant scope) cannot resolve context.
 */
export class ScopeError extends OrmError {
  /**
   * @param {string} scopeName
   * @param {string} message
   * @param {{ cause?: unknown }} [options]
   */
  constructor(scopeName, message, options = {}) {
    super(message, {
      code: 'SCOPE_ERROR',
      status: 403,
      cause: options.cause,
      details: { scopeName },
    });
    this.name = 'ScopeError';
    this.scopeName = scopeName;
  }
}

/**
 * Thrown when synchronize is invoked in the production posture (any NODE_ENV other than an explicit
 * development/dev/test/testing/local) without allowUnsafeProductionSync.
 */
export class ProductionSyncError extends OrmError {
  constructor() {
    super(
      'DataSource synchronize is blocked in production: NODE_ENV must be explicitly "development", "dev", "test", "testing" or "local" to allow it (unset and unrecognised values count as production). Use versioned migrations instead, or set allowUnsafeProductionSync: true explicitly if you accept data-loss risk.',
      {
        code: 'PRODUCTION_SYNC_BLOCKED',
        status: 500,
      }
    );
    this.name = 'ProductionSyncError';
  }
}
