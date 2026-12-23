/**
 * Calculate planned archive bytes including tar headers, LongLink records,
 * alignment padding, source bytes, and end blocks. Oversized plans saturate
 * at `MAX_OBJECT_BYTES + 1`.
 *
 * @param {{ name: string, size: number }[]} files
 * @returns {number}
 */
export function plannedArchiveBytes(files: {
    name: string;
    size: number;
}[]): number;
/**
 * @param {number} plannedBytes
 */
export function assertArchiveSize(plannedBytes: number): void;
/**
 * Run the archive build for an already-resolved configuration.
 *
 * @param {ResolvedConfig} cfg
 * @param {RuntimeOptions} [runtime]
 * @returns {Promise<TarResult>}
 */
export function runArchive(cfg: ResolvedConfig, runtime?: RuntimeOptions): Promise<TarResult>;
export type ResolvedConfig = import("./config.js").ResolvedConfig;
export type GcsBucket = import("./gcs.js").GcsBucket;
export type GcsObjectInfo = import("./gcs.js").GcsObjectInfo;
export type TarResult = import("./index.js").TarResult;
export type RuntimeOptions = {
    /**
     * - Metadata page size (default 500)
     */
    pageSize?: number | undefined;
    /**
     * - Deterministic work-prefix token (tests)
     */
    runToken?: string | undefined;
};
