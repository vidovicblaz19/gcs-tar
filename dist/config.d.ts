/**
 * Merge user options with defaults. Validates required fields and file specs.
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
