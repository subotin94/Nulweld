// @ts-check
/**
 * Structured validation issues and `SchemaValidationError`.
 */

import { defineSafeProperty } from './compat.js';

/**
 * @typedef {string | number} PathSegment
 */

/**
 * @typedef {object} SchemaIssue
 * @property {readonly PathSegment[]} path
 * @property {string} code
 * @property {string} message
 */

/**
 * Creates a normalized validation issue object.
 * @param {readonly PathSegment[]} path
 * @param {string} code
 * @param {string} message
 * @returns {SchemaIssue}
 */
export function createIssue(path, code, message) {
  return {
    path: path.slice(),
    code,
    message,
  };
}

/**
 * Formats a path array into a human-readable dotted/bracket string.
 * @param {readonly PathSegment[]} path
 * @returns {string}
 */
export function formatPath(path) {
  if (!path || path.length === 0) return '(root)';
  if (path.length === 1 && path[0] === '') return '""';
  let out = '';
  for (let i = 0; i < path.length; i++) {
    const seg = path[i];
    if (typeof seg === 'number') {
      out += `[${seg}]`;
    } else if (i === 0) {
      out += String(seg);
    } else {
      out += `.${String(seg)}`;
    }
  }
  return out;
}

/**
 * Formats a list of validation issues into a readable error summary.
 * @param {readonly SchemaIssue[]} issues
 * @returns {string}
 */
function buildErrorMessage(issues) {
  if (!issues || issues.length === 0) {
    return 'Validation failed';
  }
  const summary = issues
    .slice(0, 5)
    .map((issue) => `${formatPath(issue.path)}: ${issue.message}`)
    .join('; ');
  if (issues.length > 5) {
    return `Validation failed (${issues.length} issues): ${summary}; ...`;
  }
  return `Validation failed: ${summary}`;
}

/**
 * Error thrown by `schema.parse(input)` when validation fails.
 */
export class SchemaValidationError extends Error {
  /**
   * @param {readonly SchemaIssue[]} issues
   * @param {string} [message]
   */
  constructor(issues, message) {
    const normalized = Array.isArray(issues)
      ? issues.map((issue) => {
          const obj = issue && typeof issue === 'object' ? issue : null;
          return createIssue(
            obj && Array.isArray(obj.path) ? obj.path : [],
            obj && typeof obj.code === 'string' ? obj.code : 'custom',
            obj && typeof obj.message === 'string' ? obj.message : 'Invalid input',
          );
        })
      : [];
    super(message ?? buildErrorMessage(normalized));
    this.name = 'SchemaValidationError';
    /** @type {readonly SchemaIssue[]} */
    this.issues = normalized;
    /** @type {'SCHEMA_VALIDATION_ERROR'} */
    this.code = 'SCHEMA_VALIDATION_ERROR';
  }

  /**
   * Groups issue messages into `{ formErrors: string[], fieldErrors: Record<string, string[]> }`.
   * @returns {{ formErrors: string[], fieldErrors: Record<string, string[]> }}
   */
  flatten() {
    /** @type {string[]} */
    const formErrors = [];
    /** @type {Record<string, string[]>} */
    const fieldErrors = Object.create(null);

    for (const issue of this.issues) {
      if (issue.path.length === 0) {
        formErrors.push(issue.message);
      } else {
        const key = String(issue.path[0]);
        if (!fieldErrors[key]) {
          fieldErrors[key] = [];
        }
        fieldErrors[key].push(issue.message);
      }
    }

    /** @type {Record<string, string[]>} */
    const safeFieldErrors = {};
    for (const key of Object.keys(fieldErrors)) {
      defineSafeProperty(safeFieldErrors, key, fieldErrors[key]);
    }

    return {
      formErrors,
      fieldErrors: safeFieldErrors,
    };
  }

  /**
   * Serializes the validation error for JSON API responses.
   * @returns {{ name: string, code: string, message: string, issues: readonly SchemaIssue[] }}
   */
  toJSON() {
    return {
      name: this.name,
      code: this.code,
      message: this.message,
      issues: this.issues,
    };
  }
}
