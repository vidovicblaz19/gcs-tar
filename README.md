# gcs-tar

Create tar archives from GCS objects using [server-side compose](https://cloud.google.com/storage/docs/composite-objects) — **zero data transfer, near-zero CPU**.

Instead of downloading files to build a tar locally, the library uploads tiny 512B tar headers and composes them together with source objects entirely on GCS. Files of any size — terabytes included — are referenced in-place.

```js
import { Storage } from '@google-cloud/storage';
import { createTar } from 'gcs-tar';

const bucket = new Storage().bucket('my-bucket');

await createTar({
  bucket,
  files: [
    'photos/vacation/img001.jpg',
    'documents/report.pdf',
    'data/export.csv',
  ],
  targetKey: 'archive.tar',
});
// => { key: 'archive.tar', size: '15204352', crc32c: 'abc123==' }
```

## How it works

For each file, a 512B tar header is uploaded. Padding (0–511B) is assembled from pre-cached zero-blocks. All parts — headers, source files, pads, end-of-archive — are composed server-side using GCS's compose API (up to 32 parts per call, batched in a merge tree for larger sets).

Pad lookups are cached for the duration of a run, so each distinct padding size is resolved with a single existence check (and compose, if needed) no matter how many files share it.

Metadata lookups, header uploads, and compose batches run with bounded internal concurrency (tunable via the `concurrency` option), so large archives neither flood the API with simultaneous requests nor upload parts strictly one at a time.

```
┌──────────┐  ┌──────────────┐  ┌────────┐
│  header  │  │  source file │  │  pad   │  …  × N files  …  end-blocks
│  512 B   │  │   (in-place) │  │ 0-511B │
└──────────┘  └──────────────┘  └────────┘
     ▲              ▲               ▲
  uploaded      already in        cached
  as object     source bucket     zero-fill
```

## Install

```
npm install gcs-tar @google-cloud/storage
```

`@google-cloud/storage` is a peer dependency — you bring your own instance.

### Supported versions

| gcs-tar | Node.js | `@google-cloud/storage` |
|---------|---------|-------------------------|
| 1.x | >= 18 | `^7.0.0` or `^8.0.0` |
| 2.0 (planned) | >= 22 | `^8.0.0` or `^9.0.0` |

- `@google-cloud/storage` v8 requires Node.js 22 or newer. On Node.js 18 and 20, use v7 (`npm install @google-cloud/storage@^7`).
- `@google-cloud/storage` v9 is not supported yet. It is a new major with open regressions around custom endpoints and emulator authentication, which this library's integration tests rely on; it will be adopted in 2.0 once those settle.
- Node.js 18 and 20 are end-of-life upstream. gcs-tar 1.x keeps them working for existing users; 2.0 will require Node.js 22 or newer.
- CI runs unit tests on Node.js 18, 20, 22, 24, and 26, and runs the integration suite against both `@google-cloud/storage` v7 and v8.

TypeScript declarations are generated from the source JSDoc and published alongside the package, so both TypeScript and JavaScript consumers get autocomplete and type checking.

## API

### `createTar(opts)`

| Option | Type | Required | Default | Description |
|--------|------|----------|---------|-------------|
| `bucket` | `Bucket` | yes | — | GCS Bucket instance |
| `files` | `(string \| TarFileSpec)[]` | yes | — | Object keys to include |
| `targetKey` | `string` | yes | — | Destination key for the tar |
| `workPrefix` | `string` | no | `"tmp/gcs-tar/"` | Temp work directory prefix |
| `padPrefix` | `string` | no | `"tmp/gcs-tar-pad/"` | Pad object cache prefix |
| `validation` | `boolean` | no | `true` | CRC32C integrity check on uploads |
| `lowMemory` | `boolean` | no | `false` | Process files page-by-page |
| `largeFileSupport` | `boolean` | no | `true` | GNU base-256 encoding for entries >= 8 GiB |
| `concurrency` | `number \| { metadata?, uploads?, compose? }` | no | `16 / 8 / 8` | Caps concurrent GCS requests per phase |

With `lowMemory: true`, files are resolved and composed one page at a time. Each page is composed into an intermediate segment using the same merge tree as the normal path, then the segments are stitched together. This reduces metadata memory usage and keeps every compose request within GCS's 32-source limit.

`concurrency` controls how many GCS requests run at once. A positive integer applies the same cap to all three phases; an object tunes them separately (`metadata` lookups, header/part `uploads`, and `compose` batches). Defaults are 16, 8, and 8. Raise them to speed up very large archives, or lower them to reduce load on the project. Invalid values throw `TarGcsError` with `ErrCode.INVALID_CONFIG`.

Tar's classic octal size field tops out just under 8 GiB per entry. With `largeFileSupport` enabled (default), entries of 8 GiB or larger use GNU base-256 encoding. GNU tar and bsdtar support this, but some strict or legacy tar readers may not. Set `largeFileSupport: false` to reject such entries with `ErrCode.FILE_TOO_LARGE` instead. This limit is per entry; total archive size is still bounded by GCS's 5 TiB object limit.

Returns: `Promise<{ key: string, size: string, crc32c: string }>`

#### File specs

Each entry in `files` can be a plain string (metadata fetched automatically) or an object:

```js
{ name: 'path/to/file', size: 12345, mtime: new Date() }
```

`size` and `mtime` are optional — the library fetches them from GCS if omitted.

Each entry must be a non-empty string or an object with a non-empty `name`. `size`, when provided, must be a non-negative safe integer, and `mtime` must be a valid `Date`. `targetKey` must be a non-empty string; `workPrefix` and `padPrefix`, when provided, must be strings; and `concurrency`, when provided, must be a positive integer or an object of positive integers. Config and file specs are validated before any GCS requests, and invalid values throw `TarGcsError` with `ErrCode.INVALID_CONFIG` and a `detail.field` naming the offending option.

## Operational limits

`createTar` relies on the GCS compose API, which imposes constraints beyond this library:

- **Same bucket:** all files must be in the bucket passed as `bucket`.
- **Same storage class:** all source objects must use the same storage class. GCS compose rejects mixed storage classes.
- **Temporary object class:** headers and pads are uploaded using the bucket's default storage class. If the sources use a different class, compose will fail. Use a bucket whose default class matches the sources, or keep sources in the bucket default class.
- **Non-Standard classes:** composing Nearline, Coldline, or Archive objects can incur retrieval and early-deletion charges, and temporary objects inherit the same class. GCS recommends Standard storage for compose operations.
- **Maximum size:** the final composed tar is limited to 5 TiB, GCS's maximum object size.
- **Source immutability:** do not overwrite or delete source objects while `createTar` is running. Headers are based on metadata fetched before compose; source generations are not currently pinned, so changing a source can produce an invalid archive.
- **Versioning and soft delete:** cleanup is best-effort. With Object Versioning or soft delete enabled, deleted temporary objects may become noncurrent or soft-deleted and still incur storage costs. Keep lifecycle rules on `workPrefix` and `padPrefix`; see [Cleanup](#cleanup).

### Permissions

The caller needs:

- `storage.objects.get` on source objects
- `storage.objects.create` on the bucket for headers, pads, and the target
- `storage.objects.delete` for temporary-object cleanup and overwriting an existing target
- `storage.objects.list` for pad discovery

A role that grants these permissions, such as `roles/storage.objectUser`, is sufficient.

## Cleanup

The library creates temporary objects under `workPrefix` (default `tmp/gcs-tar/`) — headers, intermediate merges — and cached zero-fill padding objects under `padPrefix` (default `tmp/gcs-tar-pad/sz/`). These are **not** auto-cleaned up.

Recommended: set a **lifecycle rule** on your bucket to delete objects older than 24 hours:

```
tmp/gcs-tar/       → delete after 24 hours
tmp/gcs-tar-pad/sz/ → delete after 24 hours
```

## `TarGcsError`

Thrown for invalid config or file specs (missing required options, malformed `workPrefix`/`padPrefix`, or invalid entries), invalid entry sizes, and entries that exceed tar's octal size limit when `largeFileSupport` is disabled. Compose batching failures are reported as `AggregateError`, not `TarGcsError`. Check `error.code` for `ErrCode.INVALID_CONFIG`, `ErrCode.INVALID_SIZE`, or `ErrCode.FILE_TOO_LARGE`; for config errors, `error.detail.field` names the invalid option.

## License

MIT
