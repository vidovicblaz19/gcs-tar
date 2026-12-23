import { TarGcsError, ErrCode } from './errors.js';
import { DEFAULT_CONCURRENCY } from './concurrency.js';

const DEFAULT_WORK_PREFIX = '__gcs_tar__/work/';
const DEFAULT_PAD_PREFIX = '__gcs_tar__/pads/';
const RESERVED_WORK_ROOT = '__gcs_tar__';

/**
 * @typedef {import('./gcs.js').GcsBucket} GcsBucket
 */

/**
 * @typedef {object} TarFileSpec
 * @property {string} name   - GCS object key
 * @property {number} [size]  - File size in bytes (fetched if omitted)
 * @property {Date}   [mtime] - Modification time fallback when object metadata lacks updated
 */

/**
 * Per-phase concurrency limits. Omitted keys use the library defaults.
 *
 * @typedef {object} TarConcurrency
 * @property {number} [metadata] - Max concurrent metadata requests (default 16)
 * @property {number} [uploads]  - Max concurrent header/part uploads (default 8)
 * @property {number} [compose]  - Max concurrent compose batches (default 8)
 */

/**
 * @typedef {object} TarGcsConfig
 * @property {GcsBucket}            bucket      - GCS Bucket instance (required)
 * @property {(string|TarFileSpec)[]} files     - GCS object keys to include (required)
 * @property {string}               targetKey   - Destination key for the .tar file (required; must not be inside workPrefix, padPrefix, or the reserved __gcs_tar__ root)
 * @property {string}               [workPrefix]- Shared work prefix (default "__gcs_tar__/work/")
 * @property {string}               [padPrefix] - Pad object prefix (default "__gcs_tar__/pads/"; derived as "<workPrefix trimmed>-pad/" for custom workPrefix)
 * @property {boolean}              [lowMemory] - Process files in pages (default false)
 * @property {boolean}              [validation] - Enable CRC32C validation on uploads (default true)
 * @property {boolean}              [largeFileSupport] - Use GNU base-256 for entries >= 8 GiB (default true; requires a reader that supports the GNU extension)
 * @property {number|TarConcurrency} [concurrency] - Cap concurrent GCS work per phase (default 16/8/8)
 */

/**
 * @typedef {object} ResolvedConfig
 * @property {GcsBucket}               bucket
 * @property {(string|TarFileSpec)[]}  files
 * @property {string}                  targetKey
 * @property {string}                  workPrefix
 * @property {string}                  padPrefix
 * @property {boolean}                 lowMemory
 * @property {boolean}                 validation
 * @property {boolean}                 largeFileSupport
 * @property {{ metadata: number, uploads: number, compose: number }} concurrency
 */

/**
 * @param {string} message
 * @param {Record<string, unknown>} detail
 * @returns {TarGcsError}
 */
function invalidConfig(message, detail) {
  return new TarGcsError(message, { code: ErrCode.INVALID_CONFIG, detail });
}

/**
 * @param {unknown} value
 * @returns {boolean}
 */
function isNonEmptyString(value) {
  return typeof value === 'string' && value.length > 0;
}

/**
 * Boundary-aware check for whether an object key equals or lies under a prefix.
 *
 * @param {string} key
 * @param {string} prefix
 * @returns {boolean}
 */
function isUnderPrefix(key, prefix) {
  const normalized = prefix.replace(/\/?$/, '/');
  return key === normalized.slice(0, -1) || key.startsWith(normalized);
}

/**
 * @param {unknown} value
 * @returns {boolean}
 */
function isBucketLike(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const candidate = /** @type {Record<string, unknown>} */ (value);
  return (
    typeof candidate.file === 'function' &&
    typeof candidate.combine === 'function' &&
    typeof candidate.getFiles === 'function'
  );
}

/**
 * @param {unknown} value
 * @returns {boolean}
 */
function isNonNegativeSafeInteger(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

/**
 * @param {unknown} value
 * @returns {value is number}
 */
function isPositiveSafeInteger(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

/**
 * Normalize the concurrency option into per-phase limits.
 *
 * @param {unknown} value
 * @returns {{ metadata: number, uploads: number, compose: number }}
 */
function resolveConcurrency(value) {
  if (value === undefined) return { ...DEFAULT_CONCURRENCY };

  if (typeof value === 'number') {
    if (!isPositiveSafeInteger(value)) {
      throw invalidConfig(
        'concurrency must be a positive integer or an object of positive integers.',
        { field: 'concurrency', value },
      );
    }
    return { metadata: value, uploads: value, compose: value };
  }

  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw invalidConfig(
      'concurrency must be a positive integer or an object of positive integers.',
      { field: 'concurrency', received: typeof value },
    );
  }

  const limits = /** @type {Record<string, unknown>} */ (value);
  /** @type {('metadata'|'uploads'|'compose')[]} */
  const allowed = ['metadata', 'uploads', 'compose'];

  for (const key of Object.keys(limits)) {
    if (!allowed.some((name) => name === key)) {
      throw invalidConfig(`concurrency.${key} is not a supported option.`, {
        field: `concurrency.${key}`,
        supported: allowed,
      });
    }
  }

  /** @type {{ metadata: number, uploads: number, compose: number }} */
  const resolved = { ...DEFAULT_CONCURRENCY };

  for (const key of allowed) {
    const limit = limits[key];
    if (limit === undefined) continue;
    if (!isPositiveSafeInteger(limit)) {
      throw invalidConfig(`concurrency.${key} must be a positive integer.`, {
        field: `concurrency.${key}`,
        value: limit,
      });
    }
    resolved[key] = limit;
  }

  return resolved;
}

/**
 * Merge user options with defaults. Validates required fields, options, and file specs.
 * padPrefix defaults to "__gcs_tar__/pads/" when workPrefix is default; for a
 * custom workPrefix it is derived by appending "-pad" unless overridden.
 *
 * @param {TarGcsConfig} userOpts
 * @returns {ResolvedConfig}
 * @throws {TarGcsError}
 */
export function resolveConfig(userOpts) {
  if (!userOpts || typeof userOpts !== 'object') {
    throw invalidConfig(
      'Config must be an object with at least "bucket", "files", and "targetKey".',
      { field: 'config' },
    );
  }

  const missing = [];
  if (!userOpts.bucket) missing.push('bucket');
  if (userOpts.files === undefined) missing.push('files');
  if (userOpts.targetKey === undefined) missing.push('targetKey');

  if (missing.length > 0) {
    throw new TarGcsError(
      `Missing required config: ${missing.join(', ')}.`,
      { code: ErrCode.INVALID_CONFIG, detail: { missing } },
    );
  }

  if (!isBucketLike(userOpts.bucket)) {
    throw invalidConfig(
      'bucket must be a GCS Bucket-like object (file, combine, and getFiles methods required).',
      { field: 'bucket', received: typeof userOpts.bucket },
    );
  }

  if (!isNonEmptyString(userOpts.targetKey)) {
    throw invalidConfig('targetKey must be a non-empty string.', {
      field: 'targetKey',
      received: typeof userOpts.targetKey,
    });
  }

  if (!Array.isArray(userOpts.files)) {
    throw invalidConfig('files must be an array.', {
      field: 'files',
      received: typeof userOpts.files,
    });
  }

  if (userOpts.workPrefix !== undefined && !isNonEmptyString(userOpts.workPrefix)) {
    throw invalidConfig('workPrefix must be a non-empty string when provided.', {
      field: 'workPrefix',
      received: typeof userOpts.workPrefix,
    });
  }

  if (userOpts.padPrefix !== undefined && !isNonEmptyString(userOpts.padPrefix)) {
    throw invalidConfig('padPrefix must be a non-empty string when provided.', {
      field: 'padPrefix',
      received: typeof userOpts.padPrefix,
    });
  }

  for (const field of /** @type {const} */ ([
    'lowMemory',
    'validation',
    'largeFileSupport',
  ])) {
    const value = userOpts[field];
    if (value !== undefined && typeof value !== 'boolean') {
      throw invalidConfig(`${field} must be a boolean when provided.`, {
        field,
        received: typeof value,
      });
    }
  }

  for (let i = 0; i < userOpts.files.length; i++) {
    const entry = /** @type {unknown} */ (userOpts.files[i]);
    const field = `files[${i}]`;

    if (typeof entry === 'string') {
      if (entry.length === 0) {
        throw invalidConfig(`${field} must be a non-empty string.`, { field, index: i });
      }
      continue;
    }

    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      throw invalidConfig(
        `${field} must be a non-empty string or an object with a non-empty "name".`,
        { field, index: i, received: typeof entry },
      );
    }

    const spec = /** @type {Record<string, unknown>} */ (entry);

    if (!isNonEmptyString(spec.name)) {
      throw invalidConfig(`${field}.name must be a non-empty string.`, {
        field: `${field}.name`,
        index: i,
        received: typeof spec.name,
      });
    }

    if (spec.size !== undefined && spec.size !== null && !isNonNegativeSafeInteger(spec.size)) {
      throw invalidConfig(`${field}.size must be a non-negative safe integer.`, {
        field: `${field}.size`,
        index: i,
        value: spec.size,
      });
    }

    if (spec.mtime !== undefined && spec.mtime !== null) {
      const mtime = spec.mtime;
      if (!(mtime instanceof Date) || Number.isNaN(mtime.getTime())) {
        throw invalidConfig(`${field}.mtime must be a valid Date.`, {
          field: `${field}.mtime`,
          index: i,
          value: mtime instanceof Date ? mtime.toString() : typeof mtime,
        });
      }
    }
  }

  const workPrefix = (userOpts.workPrefix ?? DEFAULT_WORK_PREFIX).replace(/\/?$/, '/');
  const padPrefix = (
    userOpts.padPrefix ??
    (workPrefix === DEFAULT_WORK_PREFIX
      ? DEFAULT_PAD_PREFIX
      : `${workPrefix.replace(/\/$/, '')}-pad/`)
  ).replace(/\/?$/, '/');

  if (
    isUnderPrefix(userOpts.targetKey, workPrefix) ||
    isUnderPrefix(userOpts.targetKey, padPrefix) ||
    isUnderPrefix(userOpts.targetKey, RESERVED_WORK_ROOT)
  ) {
    throw invalidConfig(
      `targetKey must not be inside the configured work/pad prefixes or the reserved "${RESERVED_WORK_ROOT}/" root.`,
      {
        field: 'targetKey',
        workPrefix,
        padPrefix,
        reservedPrefix: `${RESERVED_WORK_ROOT}/`,
      },
    );
  }

  const concurrency = resolveConcurrency(userOpts.concurrency);

  return {
    bucket: /** @type {GcsBucket} */ (userOpts.bucket),
    targetKey: userOpts.targetKey,
    files: userOpts.files,
    workPrefix,
    padPrefix,
    lowMemory: userOpts.lowMemory ?? false,
    validation: userOpts.validation ?? true,
    largeFileSupport: userOpts.largeFileSupport ?? true,
    concurrency,
  };
}
