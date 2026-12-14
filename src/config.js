import { TarGcsError, ErrCode } from './errors.js';

/**
 * @typedef {import('./gcs.js').GcsBucket} GcsBucket
 */

/**
 * @typedef {object} TarFileSpec
 * @property {string} name   - GCS object key
 * @property {number} [size]  - File size in bytes (fetched if omitted)
 * @property {Date}   [mtime] - Modification time (defaults to now)
 */

/**
 * @typedef {object} TarGcsConfig
 * @property {GcsBucket}            bucket      - GCS Bucket instance (required)
 * @property {(string|TarFileSpec)[]} files     - GCS object keys to include (required)
 * @property {string}               targetKey   - Destination key for the .tar file (required)
 * @property {string}               [workPrefix]- Shared work prefix (default "tmp/gcs-tar/")
 * @property {string}               [padPrefix] - Pad object prefix (derived: "tmp/gcs-tar-pad/")
 * @property {boolean}              [lowMemory] - Process files in pages (default false)
 * @property {boolean}              [validation] - Enable CRC32C validation on uploads (default true)
 * @property {boolean}              [largeFileSupport] - Use GNU base-256 for entries >= 8 GiB (default true; requires a reader that supports the GNU extension)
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
 * @param {unknown} value
 * @returns {boolean}
 */
function isNonNegativeSafeInteger(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

/**
 * Merge user options with defaults. Validates required fields and file specs.
 * padPrefix is derived from workPrefix by appending "-pad" unless overridden.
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

  if (userOpts.workPrefix !== undefined && typeof userOpts.workPrefix !== 'string') {
    throw invalidConfig('workPrefix must be a string when provided.', {
      field: 'workPrefix',
      received: typeof userOpts.workPrefix,
    });
  }

  if (userOpts.padPrefix !== undefined && typeof userOpts.padPrefix !== 'string') {
    throw invalidConfig('padPrefix must be a string when provided.', {
      field: 'padPrefix',
      received: typeof userOpts.padPrefix,
    });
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

  const workPrefix = (userOpts.workPrefix ?? 'tmp/gcs-tar/').replace(/\/?$/, '/');
  const padPrefix = (userOpts.padPrefix ?? `${workPrefix.replace(/\/$/, '')}-pad/`).replace(/\/?$/, '/');

  return {
    bucket: /** @type {GcsBucket} */ (userOpts.bucket),
    targetKey: userOpts.targetKey,
    files: userOpts.files,
    workPrefix,
    padPrefix,
    lowMemory: userOpts.lowMemory ?? false,
    validation: userOpts.validation ?? true,
    largeFileSupport: userOpts.largeFileSupport ?? true,
  };
}
