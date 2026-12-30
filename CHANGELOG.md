# Changelog

## 2.0.4

### Changed

- Updated dev tooling to TypeScript 7.1, esbuild 0.28.2, and `@types/node` 26, and regenerated `dist/` declarations for the TypeScript 7 emitter.
- Added explicit Node type configuration to TypeScript configs for TypeScript 7 compatibility.
- Kept `@google-cloud/storage` devDependency on the lowest supported peer major (`7.x`); Dependabot now groups only minor/patch updates and ignores major updates for build tooling and dev runtime dependencies to keep committed declarations stable.

## 2.0.3

### Fixed

- `resolveFilesPaged` now rejects a non-positive or non-integer `pageSize` with `RangeError` instead of potentially looping or slicing incorrectly.

### Changed

- Internal cleanup: removed unused `GcsStorage` typedef and unused fake upload parameter; corrected `TarFileSpec.mtime` JSDoc to describe fallback behavior when object metadata lacks `updated`.
- Published package contents now include only `dist/index.js` and the public declaration chain (`index`, `config`, `gcs`, `errors`), excluding internal declaration files.

## 2.0.2

### Changed

- Added Dependabot configuration for npm dependencies and GitHub Actions.

## 2.0.1

### Changed

- README now links to the companion [`azure-tar`](https://www.npmjs.com/package/azure-tar) package for Azure Blob Storage users.

## 2.0.0

Reserved temporary layout and lifecycle-only cleanup release.

### Breaking Changes

- **Default temporary prefixes moved under `__gcs_tar__/`.** `workPrefix` now defaults to `"__gcs_tar__/work/"` (previously `"tmp/gcs-tar/"`) and `padPrefix` now defaults to `"__gcs_tar__/pads/"` (previously `"tmp/gcs-tar-pad/"`). A custom `workPrefix` still derives `padPrefix` as `<workPrefix without trailing slash>-pad/` when `padPrefix` is omitted; explicit `padPrefix` wins.
- **Target collisions are rejected before any GCS request.** `targetKey` values that equal or lie under the resolved `workPrefix`, resolved `padPrefix`, or reserved `__gcs_tar__/` root (including bare `__gcs_tar__`) throw `TarGcsError` with `ErrCode.INVALID_CONFIG` and `detail.field = "targetKey"`. Matching is path-boundary-aware, so lookalikes such as `__gcs_tar__backup/archive.tar` remain allowed.
- **All runtime deletion was removed.** `createTar`, `createTarLowMem`, and `composeAll` never delete temporary objects or the target on success, empty-archive, low-memory, or failure paths. Failed compose batches still throw `AggregateError` with underlying errors preserved and intermediates left for lifecycle expiry.

### Added

- Preflight 5 TiB archive-size guard: planned tar size includes headers, LongLink records, alignment padding, source bytes, and end blocks. Archives above the limit throw `TarGcsError` / `ErrCode.FILE_TOO_LARGE` (normal mode before uploads/compose; low-memory mode on cumulative page overflow), while exactly 5 TiB is allowed.
- Configuration hardening: bucket-shaped validation (`file`, `combine`, `getFiles`), boolean checks for behavior flags, non-empty prefix validation, and frozen `ErrCode`.
- Defensive metadata handling: malformed or missing GCS source/result metadata falls back safely while preserving string-valued `size` and `crc32c`.
- Lifecycle policy documentation with a concrete `gcloud storage buckets update --lifecycle-file` example, `examples/gcs-lifecycle-policy.json`, and staged migration guidance for legacy prefixes.
- Exported `TarResult` typing, GCS limits table, unit/integration coverage for the new validation, size guard, metadata fallbacks, failure behavior, byte parity, and pad expiry.

### Changed

- Permissions guidance: `storage.objects.delete` is no longer required for temporary-object cleanup; `storage.objects.list` remains required for pad discovery.
- Module structure: `index.js` is now the public facade, `pipeline.js` owns orchestration/paging/accounting with `randomUUID()` work tokens, `gcs.js` owns result metadata, and `limits.js` centralizes GCS limits.
- Tests: extracted `test/fake-gcs.js` and `test/helpers.js`; split unit suites into `create-tar-unit`, `pad-unit`, and `low-memory-unit`.
- Tooling/docs/sandbox: `npm test` runs unit tests only, `npm run test:all` runs every test file, CI runs `npm pack --dry-run`, and the sandbox supports `TAR_GCS_FILES` plus Application Default Credentials fallback.

### Migration from 1.x

- Configure a lifecycle rule on `__gcs_tar__/` (or your custom work/pad prefixes) before upgrading; temporary objects remain indefinitely without one.
- Legacy `tmp/gcs-tar/` and `tmp/gcs-tar-pad/` objects are no longer written or cleaned by the library. Delete them separately and remove or replace old lifecycle rules targeting those prefixes.
- Cached pads do not need migration; they are recreated under `__gcs_tar__/pads/` on demand.
- For a staged rollout, callers may explicitly pass `workPrefix: "tmp/gcs-tar/"` and `padPrefix: "tmp/gcs-tar-pad/"` while updating policies; runtime deletion remains disabled.

## 1.5.0

### Added
- `concurrency` option for `createTar`. Pass a positive integer to apply one cap to all GCS work, or `{ metadata, uploads, compose }` to tune each phase separately. Defaults are 16 / 8 / 8.
- Exported the `TarConcurrency` type.
- Config and file specs are now validated before any GCS requests. Invalid `targetKey`, `workPrefix`, `padPrefix`, `files` entries, `size`, `mtime`, or `concurrency` values throw `TarGcsError` with `ErrCode.INVALID_CONFIG`, and `error.detail.field` names the offending option.
- Unit tests cover the main invalid config and file-spec cases.
- Unit tests assert one `exists()`/`combine()` per distinct pad size, cache sharing across `lowMemory` pages, and no sharing between runs.
- Unit tests assert the in-flight limits for metadata, upload, and compose work, verify entry order in the composed archive, and check that user-provided per-phase limits are applied.

### Changed
- Pad lookups are cached for the duration of one `createTar` run. `ensurePad` now performs at most one existence check or compose per distinct pad size instead of one per file, removing up to ~100k redundant metadata requests on large archives. The cache is created per run, so separate runs and buckets never share state.
- Metadata lookups, header/part uploads, and compose batches now run with bounded internal concurrency. Large archives no longer issue thousands of simultaneous requests, and header uploads that were previously sequential now overlap. Source object order in the archive is unchanged.
- Config validation rejects non-positive-integer `concurrency` limits and unknown concurrency keys with `ErrCode.INVALID_CONFIG`.
- Compose batch failures still surface as `AggregateError` with one entry per failed batch.
- Temporary-object cleanup now passes `force: true` to `deleteFiles`, so one failed delete no longer aborts the rest of the cleanup batch.
- Sandbox example: replaced the hardcoded Firebase bucket and credentials file with the `TAR_GCS_BUCKET` and `GOOGLE_APPLICATION_CREDENTIALS` environment variables.

### Removed
- Unused `ErrCode.COMPOSE_ALL`. Compose batching failures continue to throw `AggregateError`, as documented.
- Dead `unpad512` helper from the integration test setup.

## 1.4.0

### Added
- Support for `@google-cloud/storage` v9. The peer dependency range is now `^7.0.0 || ^8.0.0 || ^9.0.0`. v9 requires Node.js 22 or newer.
- CI now installs and tests against `@google-cloud/storage` v9 in addition to v7 and v8 for both unit and integration suites.

### Changed
- Integration test setup supplies an explicit unauthenticated `authClient` so the fake GCS emulator works across v7, v8, and v9.
- README: updated the supported version matrix to include `@google-cloud/storage` v9.

## 1.3.0

### Added
- Support for `@google-cloud/storage` v8. The peer dependency range is now `^7.0.0 || ^8.0.0`, so consumers can use either major without a peer conflict.
- CI installs and tests against both `@google-cloud/storage` v7 and v8, and runs the integration suite against each major.
- README: documented the supported Node.js and `@google-cloud/storage` version matrix, including the planned 2.0 policy.

### Changed
- Node.js 18 and 20 remain supported in 1.x even though they are end-of-life upstream. Dropping them would be a breaking change, so it is reserved for 2.0. On Node.js 18 and 20, pair gcs-tar with `@google-cloud/storage` v7, since v8 requires Node.js 22 or newer.
- `@google-cloud/storage` v9 is not supported yet. It is a new major with open regressions around custom endpoints and emulator authentication; it will be adopted in 2.0 once those settle.

## 1.2.0

### Added
- TypeScript declarations are now generated from the source JSDoc during the build and published with the package (`types` + `exports.types`). TypeScript and JavaScript consumers get autocomplete and type checking for `createTar`, `TarGcsError`, and `ErrCode`.
- Exported `TarFileSpec` and the `ErrCodeValue` union from the package root.
- Added a TypeScript consumer smoke test (`npm run test:types`) and wired it into CI and `prepublishOnly`.

### Changed
- `ErrCode` members now carry literal types (e.g. `"ERR_INVALID_CONFIG"`) instead of the widened `string`.

## 1.1.4

### Added
- README: documented GCS compose constraints (same bucket and storage class), required IAM permissions, source immutability, the 5 TiB archive limit, and versioning/soft-delete cost notes.

## 1.1.3

### Fixed
- Long filenames are now measured by UTF-8 byte length, so multibyte names of 100 bytes or more correctly use GNU LongLink records.
- Temporary header object keys now use per-entry indexes instead of the source filename, avoiding GCS object-name limits for very long names and collisions when the same name appears twice.

## 1.1.2

### Changed
- Publishing now uses npm trusted publishing (OIDC) and staged publishing. GitHub Actions stages the release and a maintainer approves it with 2FA before it becomes installable.
- The Publish workflow pins npm `11.19.1` and no longer requires an `NPM_TOKEN` secret.

## 1.1.1

### Changed
- CI now tests Node.js 18, 20, 22, 24, and 26, verifies the committed `dist/` bundle, and uses `actions/checkout@v7` / `actions/setup-node@v7`.
- Publish workflow now runs integration tests, checks the release tag against `package.json`, and publishes GitHub prereleases under the npm `next` dist-tag.
- Pinned the fake GCS emulator image to `1.56.1`.

## 1.1.0

### Added
- `largeFileSupport` option (default `true`) to encode tar entries of 8 GiB or larger using GNU base-256 size fields. This is supported by GNU tar and bsdtar; set `largeFileSupport: false` to reject oversized entries with `ErrCode.FILE_TOO_LARGE` instead.

### Fixed
- Entries of 8 GiB or larger were silently encoded with a truncated octal size field, producing invalid archives.

## 1.0.4

### Fixed
- `lowMemory` mode now composes each page through the merge-tree helper instead of sending all page sources to a single compose request. Pages that produced more than 32 sources exceeded GCS's compose limit and failed.

## 1.0.3

### Fixed
- `pad512` overflowed above 2 GiB due to 32-bit bitwise arithmetic, producing negative or zero padding for large files. Padding now uses arithmetic rounding.

## 1.0.2

### Added
- README: lifecycle/cleanup recommendations for `tmp/gcs-tar/` and `tmp/gcs-tar-pad/sz/` (24h TTL).

## 1.0.1

### Added
- GNU tar LongLink (`typeflag 'L'`) support for filenames >= 100 chars (`encodeLongLinkHeader`). Full pathnames are now preserved in a `././@LongLink` record; the regular header carries a best-effort truncated name as a fallback.
- Integration tests for edge cases:
  - 100 small files (1 byte each, exercises the 2-level compose merge tree and pad subsystem)
  - 5 MB file (large-object compose correctness)
  - Long filenames: 80, 99, 100, and 200 characters (via LongLink extension)

### Fixed
- Filenames > 99 chars were silently truncated to the first 99 bytes of the POSIX name field. Long names now round-trip correctly through LongLink records.

## 1.0.0

- Initial release: server-side tar creation from GCS objects using compose API.
