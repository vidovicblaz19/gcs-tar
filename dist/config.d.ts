export type GcsBucket = import('./gcs.js').GcsBucket;
export type TarFileSpec = {
    /**
     * - GCS object key
     */
    name: string;
    /**
     * - File size in bytes (fetched if omitted)
     */
    size?: number;
    /**
     * - Modification time fallback when object metadata lacks updated
     */
    mtime?: Date;
};
export type TarConcurrency = {
    /**
     * - Max concurrent metadata requests (default 16)
     */
    metadata?: number;
    /**
     * - Max concurrent header/part uploads (default 8)
     */
    uploads?: number;
    /**
     * - Max concurrent compose batches (default 8)
     */
    compose?: number;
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
     * - Destination key for the .tar file (required; must not be inside workPrefix, padPrefix, or the reserved __gcs_tar__ root)
     */
    targetKey: string;
    /**
     * - Shared work prefix (default "__gcs_tar__/work/")
     */
    workPrefix?: string;
    /**
     * - Pad object prefix (default "__gcs_tar__/pads/"; derived as "<workPrefix trimmed>-pad/" for custom workPrefix)
     */
    padPrefix?: string;
    /**
     * - Process files in pages (default false)
     */
    lowMemory?: boolean;
    /**
     * - Enable CRC32C validation on uploads (default true)
     */
    validation?: boolean;
    /**
     * - Use GNU base-256 for entries >= 8 GiB (default true; requires a reader that supports the GNU extension)
     */
    largeFileSupport?: boolean;
    /**
     * - Cap concurrent GCS work per phase (default 16/8/8)
     */
    concurrency?: number | TarConcurrency;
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
    concurrency: {
        metadata: number;
        uploads: number;
        compose: number;
    };
};
/**
 * Merge user options with defaults. Validates required fields, options, and file specs.
 * padPrefix defaults to "__gcs_tar__/pads/" when workPrefix is default; for a
 * custom workPrefix it is derived by appending "-pad" unless overridden.
 *
 * @param {TarGcsConfig} userOpts
 * @returns {ResolvedConfig}
 * @throws {TarGcsError}
 */
export declare function resolveConfig(userOpts: TarGcsConfig): ResolvedConfig;
