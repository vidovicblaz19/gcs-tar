# gcs-tar

Create tar archives from Google Cloud Storage objects using [server-side compose](https://cloud.google.com/storage/docs/composite-objects) — **zero data transfer, near-zero CPU**.

Instead of downloading objects and building an archive locally, `gcs-tar` uploads small 512-byte tar headers and composes them with the original source objects entirely inside GCS. Source data is referenced in place, so object size does not matter (up to GCS's 5 TiB object limit).

## Related package

Using Azure Blob Storage instead of Google Cloud Storage? Use [`azure-tar`](https://www.npmjs.com/package/azure-tar) — the companion package that creates tar archives from Azure blobs using server-side block staging.

## Features

- **Server-side composition** — no object data is downloaded or re-uploaded.
- **Any number of files** — sources are combined with a parallel merge tree that respects GCS's 32-source compose limit.
- **Long filenames** — names of 100+ UTF-8 bytes are preserved using GNU tar LongLink records.
- **Large files** — entries of 8 GiB or larger are supported via GNU base-256 size encoding.
- **Reusable padding** — zero-fill padding is assembled from cached power-of-two objects and shared across runs.
- **Low-memory mode** — optionally resolves and composes large file lists page by page.
- **Bounded concurrency** — metadata, upload, and compose work run with tunable request caps.
- **Lifecycle-only cleanup** — no runtime deletion; temporary objects expire via bucket lifecycle rules.
- **TypeScript support** — type declarations are generated from the source JSDoc.

## Installation

```bash
npm install gcs-tar @google-cloud/storage
```

`@google-cloud/storage` is a peer dependency; you provide and configure your own `Storage` instance.

Requires **Node.js 18 or newer** (see [Compatibility](#compatibility)).

## Quick start

```js
import { Storage } from '@google-cloud/storage';
import { createTar } from 'gcs-tar';

const bucket = new Storage().bucket('my-bucket');

const result = await createTar({
  bucket,
  files: [
    'photos/vacation/img001.jpg',
    'documents/report.pdf',
    'data/export.csv',
  ],
  targetKey: 'archive.tar',
});

console.log(result);
// => { key: 'archive.tar', size: '15204352', crc32c: 'abc123==' }
```

All source objects must be in the same bucket as the target. The target object is overwritten if it already exists.

## How it works

For each input object, `gcs-tar` uploads a 512-byte tar header. Padding (0–511 bytes) is assembled from cached zero-byte building blocks, and the archive ends with two 512-byte zero blocks. All parts are then composed server-side:

```
┌──────────┐  ┌──────────────┐  ┌────────┐
│  header  │  │  source file │  │  pad   │  …  × N files  …  end-blocks
│  512 B   │  │   (in-place) │  │ 0-511B │
└──────────┘  └──────────────┘  └────────┘
     ▲              ▲               ▲
  uploaded      already in        cached
  as object     source bucket     zero-fill
```

If the resulting part list exceeds 32 entries, `gcs-tar` composes it in parallel batches at each level of a merge tree until a single object remains. Temporary headers, intermediate compose objects, and pads remain in the bucket for lifecycle expiry; the library performs no runtime deletions.

Pad lookups are cached for the duration of a run, so each distinct padding size is resolved with a single existence check (and compose, if needed) no matter how many files share it. Metadata lookups, header uploads, and compose batches run with bounded internal concurrency (tunable via `concurrency`), so large archives neither flood the API with simultaneous requests nor upload parts strictly one at a time.

## Compatibility

`gcs-tar` requires Node.js 18 or newer and supports `@google-cloud/storage` v7, v8, and v9.

- `@google-cloud/storage` v8 and v9 require Node.js 22 or newer. On Node.js 18 and 20, use v7 (`npm install @google-cloud/storage@^7`).

CI runs unit tests on Node.js 18, 20, 22, 24, and 26, and runs the integration suite against `@google-cloud/storage` v7, v8, and v9.

## API

### `createTar(opts)`

Creates a tar archive from GCS objects and returns its metadata.

| Option | Type | Required | Default | Description |
|--------|------|----------|---------|-------------|
| `bucket` | `Bucket` | yes | — | GCS `Bucket` instance containing all sources and the target |
| `files` | `(string \| TarFileSpec)[]` | yes | — | Objects to include in the archive, in order |
| `targetKey` | `string` | yes | — | Destination key for the `.tar` object; must not equal or lie under `workPrefix`, `padPrefix`, or the reserved `__gcs_tar__/` root |
| `workPrefix` | `string` | no | `"__gcs_tar__/work/"` | Prefix for temporary headers, intermediate compose objects, and low-memory segments |
| `padPrefix` | `string` | no | `"__gcs_tar__/pads/"` | Prefix for cached zero-fill pad objects; derived from custom `workPrefix` values |
| `validation` | `boolean` | no | `true` | Enable CRC32C integrity validation on uploaded objects |
| `lowMemory` | `boolean` | no | `false` | Resolve and compose files page by page |
| `largeFileSupport` | `boolean` | no | `true` | Use GNU base-256 encoding for entries of 8 GiB or larger |
| `concurrency` | `number \| { metadata?, uploads?, compose? }` | no | `16 / 8 / 8` | Caps concurrent GCS requests per phase |

When `padPrefix` is omitted, it defaults to `"__gcs_tar__/pads/"` if `workPrefix` resolves to the default `"__gcs_tar__/work/"`, or to `<workPrefix without trailing slash>-pad/` for a custom `workPrefix`. An explicit `padPrefix` always wins, and both prefixes are normalized to end with `/`.

With the defaults, temporary objects use these reserved paths:

```text
__gcs_tar__/work/<token>/headers/<index>
__gcs_tar__/work/<token>/int/l<level>/<index>
__gcs_tar__/work/<token>/seg-<index>
__gcs_tar__/pads/<size>
__gcs_tar__/pads/sz/<size>
```

**Returns** `Promise<TarResult>` — the target key and its GCS metadata. `size` is returned as a decimal string; `crc32c` is the object's base64 CRC32C checksum.

```ts
type TarResult = {
  key: string;
  size: string;
  crc32c: string;
};
```

#### File specs

Each entry in `files` is either a GCS object key (metadata is fetched automatically) or a spec object:

```js
{
  name: 'path/to/file',
  size: 12345,           // optional
  mtime: new Date(),     // optional
}
```

- When `size` is omitted, `size` and `updated` time are read from GCS metadata (an explicit `mtime` is used only as a fallback for the timestamp).
- When `size` is provided, no metadata request is made, and `mtime` defaults to the current time.
- Missing or malformed metadata uses safe fallbacks: an invalid source size becomes `0`, an invalid metadata timestamp falls back to the spec `mtime` and then the current time, and invalid result `size` or `crc32c` fields become empty strings.

#### Validation

Config and file specs are validated before any GCS requests are made:

- `bucket` must be a `Bucket`-like object with callable `file`, `combine`, and `getFiles` methods;
- `files` must be an array of non-empty object keys or specs with a non-empty `name`;
- `size`, when provided, must be a non-negative safe integer;
- `mtime`, when provided, must be a valid `Date`;
- `targetKey` must be a non-empty string and must not equal or lie under the resolved `workPrefix` or `padPrefix`, or the reserved `__gcs_tar__/` root (including the bare `__gcs_tar__` name); matching is path-boundary-aware, so lookalikes such as `__gcs_tar__backup/archive.tar` and `custom/work-archive.tar` remain allowed;
- `workPrefix` and `padPrefix`, when provided, must be non-empty strings;
- `lowMemory`, `validation`, and `largeFileSupport`, when provided, must be booleans;
- `concurrency` must be a positive integer or an object with positive `metadata`, `uploads`, and/or `compose` limits.

Invalid values throw `TarGcsError` with `ErrCode.INVALID_CONFIG` and `detail.field` naming the offending option. A colliding `targetKey` throws before any bucket operation.

#### Low-memory mode

With `lowMemory: true`, `files` is processed in pages of 500 entries. Each page is composed into an intermediate segment using the same merge tree, and the segments are stitched into the final archive. This bounds metadata memory usage and keeps every compose request within GCS's 32-source limit.

#### Concurrency

`concurrency` controls how many GCS requests run at once. A positive integer applies the same cap to all three phases; an object tunes them separately (`metadata` lookups, header/part `uploads`, and `compose` batches). Defaults are `16`, `8`, and `8`. Raise them to speed up very large archives, or lower them to reduce load on the project.

#### Large files and archive limits

Tar's classic octal size field supports up to 8,589,934,591 bytes (just under 8 GiB) per entry. With `largeFileSupport: true` (default), larger entries use GNU base-256 encoding, supported by GNU tar and bsdtar but not by some strict or legacy tar readers. Set `largeFileSupport: false` to reject such entries with `ErrCode.FILE_TOO_LARGE` instead.

The total archive is bounded by GCS's 5 TiB object limit. `gcs-tar` plans the tar byte size (headers, LongLink records, alignment padding, source bytes, and end blocks) and rejects archives above 5 TiB with `ErrCode.FILE_TOO_LARGE`; exactly 5 TiB is allowed. Normal runs reject before uploading pads/headers or composing, while low-memory runs reject once cumulative resolved pages exceed the limit.

## Errors

`TarGcsError` is thrown for invalid configuration and invalid tar metadata. It extends `Error` and exposes:

| Property | Type | Description |
|----------|------|-------------|
| `name` | `string` | Always `"TarGcsError"` |
| `code` | `ErrCodeValue` | One of the codes below |
| `detail` | `Record<string, unknown>` | Structured context about the failure |

| Code | `ErrCode` property | When it is thrown |
|------|--------------------|-------------------|
| `ERR_INVALID_CONFIG` | `INVALID_CONFIG` | Missing or invalid config or file specs; `detail.field` names the offending option |
| `ERR_INVALID_SIZE` | `INVALID_SIZE` | An entry size is negative or not a safe integer |
| `ERR_FILE_TOO_LARGE` | `FILE_TOO_LARGE` | An entry exceeds the octal size limit with `largeFileSupport: false`, or the planned archive exceeds GCS's 5 TiB object limit |

GCS API errors pass through unwrapped so callers can inspect SDK fields directly. Batched compose failures throw an `AggregateError` whose `errors` array contains each underlying GCS error; single-batch compose failures propagate unchanged.

## Operational limits and permissions

`createTar` relies on the GCS compose API, which imposes constraints beyond this library:

| Limit | Value |
|-------|-------|
| Sources per compose request | 32 |
| Default low-memory metadata page size | 500 entries |
| Maximum final archive object size | 5 TiB (preflight rejected with `FILE_TOO_LARGE`) |
| Tar block size / end-of-archive marker | 512 bytes / 1024 bytes |
| Cached pad objects | Powers of two from 1 to 512 bytes under `__gcs_tar__/pads/` |

- **Same bucket:** all source objects and the target must live in the bucket passed as `bucket`.
- **Same storage class:** all source objects must share one storage class; GCS compose rejects mixed classes. Temporary headers and pads are uploaded using the bucket's default storage class, so sources using a different class will fail to compose. Use a bucket whose default class matches the sources, or keep sources in the bucket's default class.
- **Non-Standard classes:** composing Nearline, Coldline, or Archive objects can incur retrieval and early-deletion charges, and temporary objects inherit the same class. GCS recommends Standard storage for compose operations.
- **Source immutability:** do not overwrite or delete source objects while `createTar` is running. Headers are built from metadata fetched before compose and source generations are not pinned, so modifying a source can produce an invalid archive.
- **Versioning and soft delete:** temporary objects are never deleted at runtime; they remain until bucket lifecycle rules expire them. With Object Versioning or soft delete enabled, expired temporary objects may also become noncurrent or soft-deleted and continue to incur storage costs. Configure lifecycle rules covering `workPrefix` and `padPrefix` (see [Cleanup](#cleanup)).

### Permissions

The caller needs the following IAM permissions:

| Permission | Required for |
|------------|--------------|
| `storage.objects.get` | Reading source object metadata |
| `storage.objects.create` | Uploading headers, pads, and the target |
| `storage.objects.list` | Discovering existing pad objects |
| `storage.objects.delete` | Not required for temporary-object cleanup; only for external deletion workflows, or if your bucket policy requires it to overwrite an existing target |

`gcs-tar` never deletes temporary or target objects at runtime, so it does not need `storage.objects.delete` for cleanup. A role such as `roles/storage.objectUser` grants all of these permissions; custom roles can omit `storage.objects.delete` when only lifecycle cleanup is used.

## Cleanup

`gcs-tar` uses **lifecycle-only cleanup**: it never deletes temporary work objects, intermediate compose objects, cached pads, or the target object at runtime. All temporary objects live under the reserved `__gcs_tar__/` root by default:

| Prefix | Contents |
|--------|----------|
| `__gcs_tar__/work/` | Temporary headers, intermediate merge-tree objects, and low-memory segments |
| `__gcs_tar__/pads/` | Cached zero-fill pad objects, including the `sz/` cache |

A bucket lifecycle rule on `__gcs_tar__/` covers both work objects and pads. Pads are treated as a cache: they expire with the lifecycle policy and are recreated on demand by the next `createTar` run when base or composed pads are missing. The target archive is never automatically deleted.

### Required lifecycle policy

Configure a bucket lifecycle rule covering `__gcs_tar__/` (or a custom prefixes rule, as described below). Without one, temporary objects remain in the bucket indefinitely and continue to incur storage costs. Example `lifecycle.json`:

```json
{
  "rule": [
    {
      "action": { "type": "Delete" },
      "condition": {
        "age": 1,
        "matchesPrefix": ["__gcs_tar__/"]
      }
    }
  ]
}
```

A copy of this example policy is available at `examples/gcs-lifecycle-policy.json`. Apply it with `gcloud` (merge the rule into your existing lifecycle policy first if the bucket already has rules, because updating replaces the full policy):

```bash
gcloud storage buckets update gs://my-bucket --lifecycle-file=lifecycle.json
```

If you customize `workPrefix` or `padPrefix`, add matching `matchesPrefix` entries for both resolved prefixes and configure a lifecycle rule that covers them. The bare `__gcs_tar__` name and keys under `__gcs_tar__/` are reserved and rejected as `targetKey` values.

### Migrating from 1.x legacy prefixes

Versions before `2.0.0` wrote under `tmp/gcs-tar/` and `tmp/gcs-tar-pad/`. New runs no longer use or clean those prefixes:

1. Add the `__gcs_tar__/` lifecycle rule (or the rule for your custom prefixes) before deploying the upgrade.
2. Remove legacy objects under `tmp/gcs-tar/` and `tmp/gcs-tar-pad/` separately with your normal GCS tooling once they are no longer needed.
3. Remove or replace lifecycle rules targeting the legacy prefixes after the legacy objects are gone; those rules do not cover the new defaults.
4. Pads do not need migration: the cache is recreated on demand under `__gcs_tar__/pads/`. Copy or compose them manually only if you want to avoid the initial rebuild.

For a staged rollout while policies are being updated, callers may explicitly pass `workPrefix: "tmp/gcs-tar/"` and `padPrefix: "tmp/gcs-tar-pad/"`; runtime deletion remains disabled for those custom prefixes.

## TypeScript

TypeScript declarations are generated from the source JSDoc and published with the package (`types` and `exports.types`), so both TypeScript and JavaScript consumers get autocomplete and type checking. The package exports `createTar`, `TarGcsError`, `ErrCode`, and the types `TarGcsConfig`, `TarFileSpec`, `TarConcurrency`, `TarResult`, `ResolvedConfig`, `GcsBucket`, `GcsObjectInfo`, and `ErrCodeValue`.

## Development and testing

```bash
npm ci
npm run typecheck
npm test                # unit suites only
npm run test:unit       # explicit unit suite file list
npm run build
npm run test:types
```

`npm test` runs the unit tests only. `npm run test:all` runs every test file, including integration tests, which require the fake GCS emulator to be running.

Start the emulator for integration tests:

```bash
docker compose up -d
# wait until http://localhost:4443 accepts connections
npm run test:integration
docker compose down
```

### Sandbox

The `sandbox/` directory contains a small example script. Configure:

- `TAR_GCS_BUCKET` for the bucket name,
- `TAR_GCS_TARGET` for the target tar name (optional),
- `TAR_GCS_FILES` as a comma-separated list of object keys (or edit `FILES` in `sandbox/test.js`),
- `GOOGLE_APPLICATION_CREDENTIALS` or `sandbox/service-account.json` for a service account key; otherwise Storage uses Application Default Credentials.

## License

MIT
