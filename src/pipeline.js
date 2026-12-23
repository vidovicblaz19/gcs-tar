import { randomUUID } from 'node:crypto';
import { encodeHeader, encodeLongLinkHeader, pad512 } from './tar.js';
import {
  getResultMeta,
  resolveFiles,
  resolveFilesPaged,
  uploadBuffer,
  composeAll,
} from './gcs.js';
import { ensureBasePads, ensurePad } from './pad.js';
import { mapLimit } from './concurrency.js';
import { DEFAULT_PAGE_SIZE, MAX_OBJECT_BYTES } from './limits.js';
import { TarGcsError, ErrCode } from './errors.js';

const END_BLOCKS_BYTES = 1024;

/**
 * @typedef {import('./config.js').ResolvedConfig} ResolvedConfig
 * @typedef {import('./gcs.js').GcsBucket} GcsBucket
 * @typedef {import('./gcs.js').GcsObjectInfo} GcsObjectInfo
 * @typedef {import('./index.js').TarResult} TarResult
 */

/**
 * @typedef {object} RuntimeOptions
 * @property {number} [pageSize] - Metadata page size (default 500)
 * @property {string} [runToken] - Deterministic work-prefix token (tests)
 */

/**
 * @param {RuntimeOptions} runtime
 * @returns {{ pageSize: number, runToken: string }}
 */
function resolveRuntime(runtime) {
  const pageSize = runtime.pageSize ?? DEFAULT_PAGE_SIZE;
  if (!Number.isInteger(pageSize) || pageSize < 1) {
    throw new RangeError(`pageSize must be a positive integer, got ${pageSize}.`);
  }

  const runToken = runtime.runToken ?? randomUUID();
  if (typeof runToken !== 'string' || runToken.length === 0) {
    throw new RangeError('runToken must be a non-empty string when provided.');
  }

  return { pageSize, runToken };
}

/**
 * @param {{ name: string, size: number }} file
 * @returns {number}
 */
function plannedEntryBytes(file) {
  const nameBytes = Buffer.byteLength(file.name, 'utf8');
  const longLinkBytes = nameBytes >= 100 ? 512 + pad512(nameBytes + 1) : 0;
  return longLinkBytes + 512 + pad512(file.size);
}

/**
 * @param {{ name: string, size: number }[]} files
 * @param {number} [startEntryBytes]
 * @returns {{ entryBytes: number, exceeded: boolean }}
 */
function accumulateEntryBytes(files, startEntryBytes = 0) {
  const maxEntryBytes = MAX_OBJECT_BYTES - END_BLOCKS_BYTES;
  let entryBytes = startEntryBytes;

  for (const file of files) {
    const additional = plannedEntryBytes(file);
    if (entryBytes > maxEntryBytes || additional > maxEntryBytes - entryBytes) {
      return { entryBytes: maxEntryBytes + 1, exceeded: true };
    }
    entryBytes += additional;
  }

  return { entryBytes, exceeded: entryBytes > maxEntryBytes };
}

/**
 * Calculate planned archive bytes including tar headers, LongLink records,
 * alignment padding, source bytes, and end blocks. Oversized plans saturate
 * at `MAX_OBJECT_BYTES + 1`.
 *
 * @param {{ name: string, size: number }[]} files
 * @returns {number}
 */
export function plannedArchiveBytes(files) {
  const { entryBytes } = accumulateEntryBytes(files);
  return entryBytes + END_BLOCKS_BYTES;
}

/**
 * @param {number} plannedBytes
 */
export function assertArchiveSize(plannedBytes) {
  if (plannedBytes <= MAX_OBJECT_BYTES) return;

  throw new TarGcsError(
    `Archive exceeds GCS's maximum object size of ${MAX_OBJECT_BYTES} bytes.`,
    {
      code: ErrCode.FILE_TOO_LARGE,
      detail: {
        plannedBytes,
        maxArchiveBytes: MAX_OBJECT_BYTES,
      },
    },
  );
}

/**
 * @param {object} opts
 * @param {GcsBucket} opts.bucket
 * @param {ResolvedConfig} opts.cfg
 * @param {GcsObjectInfo[]} opts.files
 * @param {string} opts.workBase
 * @param {Map<number, Promise<string>>} opts.pads
 * @param {number} [opts.startIndex]
 * @returns {Promise<string[]>} compose source keys for this page
 */
async function processPage({ bucket, cfg, files, workBase, pads, startIndex = 0 }) {
  const parts = await mapLimit(files, cfg.concurrency.uploads, (file, i) =>
    uploadFileParts({
      bucket,
      cfg,
      file,
      workBase,
      index: startIndex + i,
      pads,
    }),
  );

  return parts.flat();
}

/**
 * Upload the header parts for one entry and resolve its pad.
 * Returns source keys in tar order.
 *
 * @param {object} opts
 * @param {GcsBucket} opts.bucket
 * @param {ResolvedConfig} opts.cfg
 * @param {GcsObjectInfo} opts.file
 * @param {string} opts.workBase
 * @param {number} opts.index
 * @param {Map<number, Promise<string>>} opts.pads
 * @returns {Promise<string[]>}
 */
async function uploadFileParts({ bucket, cfg, file, workBase, index, pads }) {
  /** @type {string[]} */
  const sources = [];
  const nameBytes = Buffer.byteLength(file.name, 'utf8');
  const keyBase = String(index).padStart(6, '0');

  if (nameBytes >= 100) {
    const llHdrKey = `${workBase}headers/${keyBase}.longlink`;
    const llHdr = encodeLongLinkHeader(file.name);
    await uploadBuffer(bucket, llHdrKey, llHdr, { validation: cfg.validation });
    sources.push(llHdrKey);

    const llBodyLen = pad512(nameBytes + 1);
    const llBody = Buffer.alloc(llBodyLen);
    llBody.write(file.name + '\0', 0, 'utf8');
    const llBodyKey = `${workBase}headers/${keyBase}.longlink-body`;
    await uploadBuffer(bucket, llBodyKey, llBody, { validation: cfg.validation });
    sources.push(llBodyKey);
  }

  const hdrKey = `${workBase}headers/${keyBase}`;
  const hdr = encodeHeader(
    { name: file.name, size: file.size, mtime: file.updated },
    { largeFileSupport: cfg.largeFileSupport },
  );
  await uploadBuffer(bucket, hdrKey, hdr, { validation: cfg.validation });
  sources.push(hdrKey);

  sources.push(file.name);

  const padLen = (pad512(file.size) - file.size) || 0;
  const padKey = await ensurePad(bucket, cfg.padPrefix, padLen, pads);
  if (padKey) {
    sources.push(padKey);
  }

  return sources;
}

/**
 * Run the archive build for an already-resolved configuration.
 *
 * @param {ResolvedConfig} cfg
 * @param {RuntimeOptions} [runtime]
 * @returns {Promise<TarResult>}
 */
export async function runArchive(cfg, runtime = {}) {
  const { pageSize, runToken } = resolveRuntime(runtime);
  const bucket = cfg.bucket;
  const workBase = `${cfg.workPrefix}${runToken}/`;
  /** @type {Map<number, Promise<string>>} */
  const pads = new Map();

  if (cfg.lowMemory) {
    await createTarLowMem(bucket, cfg, workBase, pads, pageSize);
    return getResultMeta(bucket, cfg.targetKey);
  }

  const files = await resolveFiles(bucket, cfg.files, cfg.concurrency.metadata);
  assertArchiveSize(plannedArchiveBytes(files));
  await ensureBasePads(bucket, cfg.padPrefix, { validation: cfg.validation });

  if (files.length === 0) {
    await uploadBuffer(bucket, cfg.targetKey, Buffer.alloc(1024), { validation: cfg.validation });
    return getResultMeta(bucket, cfg.targetKey);
  }

  const composeSources = await processPage({ bucket, cfg, files, workBase, pads });
  composeSources.push(`${cfg.padPrefix}512`);
  composeSources.push(`${cfg.padPrefix}512`);

  await composeAll(
    bucket,
    composeSources,
    cfg.targetKey,
    `${workBase}int/`,
    cfg.concurrency.compose,
  );
  return getResultMeta(bucket, cfg.targetKey);
}

/**
 * Low-memory path: process files page by page, composing each
 * page into an intermediate segment, then stitch segments together.
 *
 * @param {GcsBucket} bucket
 * @param {ResolvedConfig} cfg
 * @param {string} workBase
 * @param {Map<number, Promise<string>>} pads
 * @param {number} pageSize
 * @returns {Promise<void>}
 */
async function createTarLowMem(bucket, cfg, workBase, pads, pageSize) {
  /** @type {string[]} */
  const intermediates = [];
  let fileCount = 0;
  let plannedEntryBytes = 0;
  let padsEnsured = false;

  for await (const page of resolveFilesPaged(
    bucket,
    cfg.files,
    cfg.concurrency.metadata,
    pageSize,
  )) {
    const accumulation = accumulateEntryBytes(page, plannedEntryBytes);
    if (accumulation.exceeded) {
      assertArchiveSize(accumulation.entryBytes + END_BLOCKS_BYTES);
    }
    plannedEntryBytes = accumulation.entryBytes;

    if (!padsEnsured) {
      await ensureBasePads(bucket, cfg.padPrefix, { validation: cfg.validation });
      padsEnsured = true;
    }

    const sources = await processPage({
      bucket,
      cfg,
      files: page,
      workBase,
      pads,
      startIndex: fileCount,
    });
    fileCount += page.length;

    const segIndex = String(intermediates.length).padStart(5, '0');
    const segKey = `${workBase}seg-${segIndex}`;
    await composeAll(
      bucket,
      sources,
      segKey,
      `${workBase}seg-int-${segIndex}/`,
      cfg.concurrency.compose,
    );
    intermediates.push(segKey);
  }

  if (!padsEnsured) {
    await ensureBasePads(bucket, cfg.padPrefix, { validation: cfg.validation });
  }

  if (fileCount === 0) {
    await uploadBuffer(bucket, cfg.targetKey, Buffer.alloc(1024), { validation: cfg.validation });
    return;
  }

  intermediates.push(`${cfg.padPrefix}512`);
  intermediates.push(`${cfg.padPrefix}512`);

  await composeAll(
    bucket,
    intermediates,
    cfg.targetKey,
    `${workBase}int/`,
    cfg.concurrency.compose,
  );
}
