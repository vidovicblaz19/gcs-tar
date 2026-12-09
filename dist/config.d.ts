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
 * Merge user options with defaults. Validates required fields.
 * padPrefix is derived from workPrefix by appending "-pad" unless overridden.
 *
 * @param {TarGcsConfig} userOpts
 * @returns {ResolvedConfig}
 * @throws {TarGcsError}
 */
export function resolveConfig(userOpts: TarGcsConfig): ResolvedConfig;
export type GcsBucket = import("./gcs.js").GcsBucket;
export type TarFileSpec = {
    /**
     * - GCS object key
     */
    name: string;
    /**
     * - File size in bytes (fetched if omitted)
     */
    size?: number | undefined;
    /**
     * - Modification time (defaults to now)
     */
    mtime?: Date | undefined;
};
export type TarGcsConfig = {
    /**
     * - GCS Bucket instance (required)
     */
    bucket: GcsBucket;
    /**
     * - GCS object keys to include (required)
     */
    files: (string | TarFileSpec)[];
    /**
     * - Destination key for the .tar file (required)
     */
    targetKey: string;
    /**
     * - Shared work prefix (default "tmp/gcs-tar/")
     */
    workPrefix?: string | undefined;
    /**
     * - Pad object prefix (derived: "tmp/gcs-tar-pad/")
     */
    padPrefix?: string | undefined;
    /**
     * - Process files in pages (default false)
     */
    lowMemory?: boolean | undefined;
    /**
     * - Enable CRC32C validation on uploads (default true)
     */
    validation?: boolean | undefined;
    /**
     * - Use GNU base-256 for entries >= 8 GiB (default true; requires a reader that supports the GNU extension)
     */
    largeFileSupport?: boolean | undefined;
};
export type ResolvedConfig = {
    bucket: GcsBucket;
    files: (string | TarFileSpec)[];
    targetKey: string;
    workPrefix: string;
    padPrefix: string;
    lowMemory: boolean;
    validation: boolean;
    largeFileSupport: boolean;
};
