/**
 * @typedef {import('@google-cloud/storage').Bucket} GcsBucket
 */
/**
 * Ensure base power-of-2 pad objects exist under padPrefix.
 * Skips any that already exist.
 *
 * @param {GcsBucket} bucket
 * @param {string} padPrefix - e.g., "tmp/gcs-tar-pad/"
 * @param {object} [opts]
 * @param {boolean} [opts.validation] - Enable CRC32C integrity check on uploads
 * @returns {Promise<void>}
 */
export function ensureBasePads(bucket: GcsBucket, padPrefix: string, opts?: {
    validation?: boolean | undefined;
}): Promise<void>;
/**
 * Get the pad-sz key for a given pad length. Creates the combined
 * pad object from power-of-2 building blocks if it doesn't exist yet.
 *
 * Returns an empty string if size is 0 (no padding needed).
 *
 * @param {GcsBucket} bucket
 * @param {string} padPrefix - e.g., "tmp/gcs-tar-pad/"
 * @param {number} size - padding size (0–511)
 * @returns {Promise<string>} - object key of the pad, or "" if size 0
 */
export function ensurePad(bucket: GcsBucket, padPrefix: string, size: number): Promise<string>;
export type GcsBucket = import("@google-cloud/storage").Bucket;
