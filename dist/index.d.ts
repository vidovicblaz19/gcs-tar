/**
 * @typedef {import('./config.js').TarGcsConfig} TarGcsConfig
 * @typedef {import('./config.js').TarFileSpec} TarFileSpec
 * @typedef {import('./config.js').TarConcurrency} TarConcurrency
 * @typedef {import('./config.js').ResolvedConfig} ResolvedConfig
 * @typedef {import('./gcs.js').GcsBucket} GcsBucket
 * @typedef {import('./gcs.js').GcsObjectInfo} GcsObjectInfo
 * @typedef {import('./errors.js').ErrCodeValue} ErrCodeValue
 */
/**
 * Result metadata for a committed tar archive.
 *
 * @typedef {object} TarResult
 * @property {string} key
 * @property {string} size
 * @property {string} crc32c
 */
/**
 * Create a tar archive from GCS objects using server-side compose.
 *
 * Uploads only small header parts — pads are pre-cached from
 * power-of-2 building blocks and reused across runs.
 *
 * @param {TarGcsConfig} opts
 * @returns {Promise<TarResult>}
 *
 * @throws {TarGcsError}  on invalid config or file specs
 * @throws {AggregateError}  when compose batching fails
 * @throws GCS API errors pass through unwrapped
 */
export function createTar(opts: TarGcsConfig): Promise<TarResult>;
export type TarGcsConfig = import("./config.js").TarGcsConfig;
export type TarFileSpec = import("./config.js").TarFileSpec;
export type TarConcurrency = import("./config.js").TarConcurrency;
export type ResolvedConfig = import("./config.js").ResolvedConfig;
export type GcsBucket = import("./gcs.js").GcsBucket;
export type GcsObjectInfo = import("./gcs.js").GcsObjectInfo;
export type ErrCodeValue = import("./errors.js").ErrCodeValue;
/**
 * Result metadata for a committed tar archive.
 */
export type TarResult = {
    key: string;
    size: string;
    crc32c: string;
};
export { TarGcsError, ErrCode } from "./errors.js";
