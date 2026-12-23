import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createTar } from '../src/index.js';
import { resolveConfig } from '../src/config.js';
import { resolveFiles, resolveFilesPaged, getResultMeta } from '../src/gcs.js';
import {
  assertArchiveSize,
  plannedArchiveBytes,
  runArchive,
} from '../src/pipeline.js';
import { pad512 } from '../src/tar.js';
import { MAX_OBJECT_BYTES } from '../src/limits.js';
import { TarGcsError, ErrCode } from '../src/errors.js';
import {
  METADATA_CONCURRENCY,
  UPLOAD_CONCURRENCY,
  COMPOSE_CONCURRENCY,
} from '../src/concurrency.js';
import { FakeBucket } from './fake-gcs.js';
import { asBucket, FIXED_MTIME } from './helpers.js';

describe('GCS metadata resilience', () => {
  it('sanitizes source sizes and accepts numeric strings', async () => {
    const bucket = new FakeBucket();
    const cases = /** @type {[string, unknown, number][]} */ ([
      ['missing.bin', undefined, 0],
      ['negative.bin', -1, 0],
      ['fractional.bin', 1.5, 0],
      ['invalid.bin', 'not-a-number', 0],
      ['numeric-string.bin', '123', 123],
      ['valid.bin', 42, 42],
    ]);
    for (const [name, size] of cases) {
      bucket.objects.set(name, Buffer.from('x'));
      bucket.setMetadata(name, { size, updated: FIXED_MTIME });
    }

    const resolved = await resolveFiles(
      asBucket(bucket),
      cases.map(([name]) => name),
    );

    for (let i = 0; i < cases.length; i++) {
      assert.equal(resolved[i].size, cases[i][2], cases[i][0]);
    }
  });

  it('sanitizes source updated timestamps with fallback precedence', async () => {
    const bucket = new FakeBucket();
    const metadataDate = new Date('2024-02-03T04:05:06Z');
    const fallbackDate = new Date('2020-01-02T03:04:05Z');

    bucket.objects.set('meta-date.bin', Buffer.from('x'));
    bucket.setMetadata('meta-date.bin', { updated: metadataDate });
    bucket.objects.set('bad-date.bin', Buffer.from('x'));
    bucket.setMetadata('bad-date.bin', { updated: 'not-a-date' });
    bucket.objects.set('no-date.bin', Buffer.from('x'));
    bucket.setMetadata('no-date.bin', { updated: undefined });

    const resolved = await resolveFiles(asBucket(bucket), [
      'meta-date.bin',
      { name: 'bad-date.bin', mtime: fallbackDate },
      { name: 'no-date.bin', mtime: fallbackDate },
    ]);

    assert.equal(resolved[0].updated.getTime(), metadataDate.getTime());
    assert.equal(resolved[1].updated.getTime(), fallbackDate.getTime());
    assert.equal(resolved[2].updated.getTime(), fallbackDate.getTime());

    const before = Date.now();
    const [withoutFallback] = await resolveFiles(asBucket(bucket), [{ name: 'no-date.bin' }]);
    assert.ok(withoutFallback.updated instanceof Date);
    assert.ok(!Number.isNaN(withoutFallback.updated.getTime()));
    assert.ok(withoutFallback.updated.getTime() >= before);
  });

  it('sanitizes result metadata with safe string fallbacks', async () => {
    const bucket = new FakeBucket();
    bucket.objects.set('valid.tar', Buffer.alloc(9));
    bucket.setMetadata('valid.tar', { size: '9', crc32c: 'abc123==' });
    assert.deepEqual(await getResultMeta(asBucket(bucket), 'valid.tar'), {
      key: 'valid.tar',
      size: '9',
      crc32c: 'abc123==',
    });

    bucket.objects.set('zero.tar', Buffer.alloc(0));
    bucket.setMetadata('zero.tar', { size: 0, crc32c: 123 });
    assert.deepEqual(await getResultMeta(asBucket(bucket), 'zero.tar'), {
      key: 'zero.tar',
      size: '0',
      crc32c: '',
    });

    bucket.objects.set('missing.tar', Buffer.from('x'));
    bucket.setMetadata('missing.tar', { size: undefined, crc32c: undefined });
    assert.deepEqual(await getResultMeta(asBucket(bucket), 'missing.tar'), {
      key: 'missing.tar',
      size: '',
      crc32c: '',
    });

    bucket.objects.set('invalid.tar', Buffer.from('x'));
    bucket.setMetadata('invalid.tar', { size: '12.5', crc32c: {} });
    assert.deepEqual(await getResultMeta(asBucket(bucket), 'invalid.tar'), {
      key: 'invalid.tar',
      size: '',
      crc32c: '',
    });
  });

  it('validates pageSize in resolveFilesPaged', async () => {
    const bucket = new FakeBucket();
    const iterator = resolveFilesPaged(
      asBucket(bucket),
      [],
      METADATA_CONCURRENCY,
      0,
    );
    await assert.rejects(
      () => iterator.next(),
      /pageSize must be a positive integer/,
    );
  });
});

describe('createTar archive size guard', () => {
  it('calculates planned bytes including tar overhead', () => {
    const files = [
      { name: 'short.bin', size: 0 },
      { name: 'a'.repeat(100), size: 1 },
      { name: `${'é'.repeat(60)}.txt`, size: 513 },
    ];
    let expected = 1024;
    for (const file of files) {
      const nameBytes = Buffer.byteLength(file.name, 'utf8');
      const longLink = nameBytes >= 100 ? 512 + pad512(nameBytes + 1) : 0;
      expected += longLink + 512 + pad512(file.size);
    }
    assert.equal(plannedArchiveBytes(files), expected);
  });

  it('allows exactly 5 TiB and rejects one byte over', () => {
    const exactSize = MAX_OBJECT_BYTES - 1024 - 512;
    assert.equal(
      plannedArchiveBytes([{ name: 'boundary.bin', size: exactSize }]),
      MAX_OBJECT_BYTES,
    );
    assert.doesNotThrow(() => assertArchiveSize(MAX_OBJECT_BYTES));

    assert.throws(
      () => assertArchiveSize(MAX_OBJECT_BYTES + 1),
      (err) =>
        err instanceof TarGcsError &&
        err.code === ErrCode.FILE_TOO_LARGE &&
        err.detail.plannedBytes === MAX_OBJECT_BYTES + 1 &&
        err.detail.maxArchiveBytes === MAX_OBJECT_BYTES,
    );
  });

  it('rejects oversized normal runs before any bucket operation', async () => {
    const bucket = new FakeBucket();
    await assert.rejects(
      createTar({
        bucket: asBucket(bucket),
        files: [
          {
            name: 'huge.bin',
            size: MAX_OBJECT_BYTES,
            mtime: FIXED_MTIME,
          },
        ],
        targetKey: 'huge.tar',
        validation: false,
      }),
      (err) =>
        err instanceof TarGcsError &&
        err.code === ErrCode.FILE_TOO_LARGE &&
        err.detail.maxArchiveBytes === MAX_OBJECT_BYTES,
    );

    assert.equal(bucket.deleteCalls.length, 0);
    assert.equal(bucket.saveCalls.length, 0);
    assert.equal(bucket.combineCalls.length, 0);
    assert.equal(bucket.getFilesCalls.length, 0);
    assert.equal(bucket.objects.size, 0);
  });

  it('rejects cumulative low-memory overflow before processing the overflowing page', async () => {
    const bucket = new FakeBucket();
    bucket.objects.set('small.bin', Buffer.from('x'));
    const cfg = resolveConfig({
      bucket: asBucket(bucket),
      files: [
        { name: 'small.bin', size: 1, mtime: FIXED_MTIME },
        { name: 'huge.bin', size: MAX_OBJECT_BYTES, mtime: FIXED_MTIME },
      ],
      targetKey: 'large.tar',
      lowMemory: true,
      validation: false,
    });

    await assert.rejects(
      runArchive(cfg, { pageSize: 1, runToken: 'size-test' }),
      (err) =>
        err instanceof TarGcsError &&
        err.code === ErrCode.FILE_TOO_LARGE &&
        err.detail.plannedBytes === MAX_OBJECT_BYTES + 1,
    );

    assert.equal(bucket.deleteCalls.length, 0);
    assert.equal(bucket.objects.has('large.tar'), false);
    assert.ok(bucket.objects.has('__gcs_tar__/work/size-test/headers/000000'));
    assert.equal(bucket.objects.has('__gcs_tar__/work/size-test/headers/000001'), false);
  });
});

describe('createTar failure behavior', () => {
  it('preserves a pre-existing target when a header upload fails', async () => {
    const bucket = new FakeBucket();
    bucket.objects.set('source.txt', Buffer.from('payload'));
    bucket.objects.set('existing.tar', Buffer.from('old-archive'));
    const failure = new Error('header upload failed');
    bucket.failureHooks.save = (name) =>
      name.includes('/headers/') ? failure : undefined;

    await assert.rejects(
      createTar({
        bucket: asBucket(bucket),
        files: ['source.txt'],
        targetKey: 'existing.tar',
        validation: false,
      }),
      (err) => err === failure,
    );

    assert.equal(bucket.objects.get('existing.tar')?.toString(), 'old-archive');
    assert.equal(bucket.deleteCalls.length, 0);
  });

  it('propagates a single-batch compose error unchanged and creates no new target', async () => {
    const bucket = new FakeBucket();
    bucket.objects.set('single.txt', Buffer.from('x'));
    const failure = new Error('single compose failed');
    bucket.failureHooks.combine = () => failure;

    await assert.rejects(
      createTar({
        bucket: asBucket(bucket),
        files: ['single.txt'],
        targetKey: 'single.tar',
        validation: false,
      }),
      (err) => err === failure,
    );

    assert.equal(bucket.objects.has('single.tar'), false);
    assert.equal(bucket.deleteCalls.length, 0);
  });

  it('keeps the target and leaves segments when result metadata fails', async () => {
    const bucket = new FakeBucket();
    bucket.objects.set('a.txt', Buffer.from('aaaa'));
    bucket.objects.set('b.txt', Buffer.from('bbbbbb'));
    const failure = new Error('result metadata failed');
    bucket.failureHooks.getMetadata = (name) =>
      name === 'output.tar' ? failure : undefined;

    await assert.rejects(
      createTar({
        bucket: asBucket(bucket),
        files: ['a.txt', 'b.txt'],
        targetKey: 'output.tar',
        lowMemory: true,
        validation: false,
      }),
      (err) => err === failure,
    );

    assert.equal(bucket.objects.has('output.tar'), true);
    const leftovers = [...bucket.objects.keys()].filter((name) =>
      name.startsWith('__gcs_tar__/'),
    );
    assert.ok(leftovers.length > 0);
    assert.ok(leftovers.some((name) => name.includes('/seg-00000')));
    assert.equal(bucket.deleteCalls.length, 0);
  });
});

describe('createTar lifecycle-only cleanup', () => {
  it('leaves work objects and makes no delete calls on normal success', async () => {
    const bucket = new FakeBucket();
    const files = Array.from({ length: 100 }, (_, i) => `normal-${i}.bin`);
    for (const name of files) bucket.objects.set(name, Buffer.from('x'));

    await createTar({
      bucket: /** @type {any} */ (bucket),
      files,
      targetKey: 'output.tar',
      validation: false,
    });

    assert.equal(bucket.deleteCalls.length, 0);
    const keys = [...bucket.objects.keys()];
    assert.ok(keys.includes('output.tar'));
    assert.ok(keys.some((key) => /^__gcs_tar__\/work\/[^/]+\/headers\/000000$/.test(key)));
    assert.ok(keys.some((key) => /^__gcs_tar__\/work\/[^/]+\/int\/l0\/00000$/.test(key)));
    assert.ok(keys.some((key) => key.startsWith('__gcs_tar__/pads/sz/')));
    const nonInputKeys = keys.filter((key) => !files.includes(key) && key !== 'output.tar');
    assert.ok(nonInputKeys.length > 0);
    assert.ok(nonInputKeys.every((key) => key.startsWith('__gcs_tar__/')));
  });

  it('leaves low-memory segment objects and makes no delete calls on success', async () => {
    const bucket = new FakeBucket();
    const files = Array.from({ length: 40 }, (_, i) => `page-${i}.bin`);
    for (const name of files) bucket.objects.set(name, Buffer.from('x'));

    await createTar({
      bucket: /** @type {any} */ (bucket),
      files,
      targetKey: 'output-lowmem.tar',
      lowMemory: true,
      validation: false,
    });

    assert.equal(bucket.deleteCalls.length, 0);
    const keys = [...bucket.objects.keys()];
    assert.ok(keys.includes('output-lowmem.tar'));
    assert.ok(keys.some((key) => /^__gcs_tar__\/work\/[^/]+\/headers\/000000$/.test(key)));
    assert.ok(keys.some((key) => /^__gcs_tar__\/work\/[^/]+\/seg-00000$/.test(key)));
    assert.ok(keys.some((key) => /^__gcs_tar__\/work\/[^/]+\/seg-int-00000\/l0\/00000$/.test(key)));
  });

  it('makes no delete calls for an empty archive', async () => {
    const bucket = new FakeBucket();

    await createTar({
      bucket: /** @type {any} */ (bucket),
      files: [],
      targetKey: 'empty.tar',
      validation: false,
    });

    assert.equal(bucket.deleteCalls.length, 0);
    assert.ok(bucket.objects.has('empty.tar'));
  });

  it('preserves AggregateError and intermediates on compose batch failure', async () => {
    const bucket = new FakeBucket();
    const files = Array.from({ length: 100 }, (_, i) => `fail-${i}.bin`);
    for (const name of files) bucket.objects.set(name, Buffer.from('x'));
    bucket.objects.set('existing-target.tar', Buffer.from('keep me'));
    const injected = new Error('injected compose failure');
    bucket.failureHooks.combine = (_sources, destination) =>
      destination.endsWith('/l0/00001') ? injected : undefined;

    await assert.rejects(
      createTar({
        bucket: /** @type {any} */ (bucket),
        files,
        targetKey: 'existing-target.tar',
        validation: false,
      }),
      (err) => {
        assert.ok(err instanceof AggregateError);
        assert.ok(err.errors.includes(injected));
        return true;
      },
    );

    assert.equal(bucket.deleteCalls.length, 0);
    const keys = [...bucket.objects.keys()];
    assert.ok(keys.some((key) => /^__gcs_tar__\/work\/[^/]+\/int\/l0\/00000$/.test(key)));
    assert.equal(bucket.objects.get('existing-target.tar')?.toString(), 'keep me');
  });

  it('leaves earlier-level intermediates when a higher merge level fails', async () => {
    const bucket = new FakeBucket();
    const files = Array.from({ length: 400 }, (_, i) => `deep-${i}.bin`);
    for (const name of files) bucket.objects.set(name, Buffer.from('x'));
    const injected = new Error('injected level-1 failure');
    bucket.failureHooks.combine = (_sources, destination) =>
      destination.endsWith('/l1/00001') ? injected : undefined;

    await assert.rejects(
      createTar({
        bucket: /** @type {any} */ (bucket),
        files,
        targetKey: 'deep.tar',
        validation: false,
      }),
      (err) => {
        assert.ok(err instanceof AggregateError);
        assert.ok(err.errors.includes(injected));
        return true;
      },
    );

    assert.equal(bucket.deleteCalls.length, 0);
    const keys = [...bucket.objects.keys()];
    assert.ok(keys.some((key) => /^__gcs_tar__\/work\/[^/]+\/int\/l0\/00000$/.test(key)));
    assert.ok(keys.some((key) => /^__gcs_tar__\/work\/[^/]+\/int\/l1\/00000$/.test(key)));
    assert.ok(!bucket.objects.has('deep.tar'));
  });

  it('makes no delete calls on low-memory compose batch failure', async () => {
    const bucket = new FakeBucket();
    const files = Array.from({ length: 40 }, (_, i) => `low-fail-${i}.bin`);
    for (const name of files) bucket.objects.set(name, Buffer.from('x'));
    bucket.failureHooks.combine = (_sources, destination) =>
      destination.includes('/seg-int-00000/l0/00001') ? new Error('batch failed') : undefined;

    await assert.rejects(
      createTar({
        bucket: /** @type {any} */ (bucket),
        files,
        targetKey: 'failed-lowmem.tar',
        lowMemory: true,
        validation: false,
      }),
      AggregateError,
    );

    assert.equal(bucket.deleteCalls.length, 0);
    assert.ok(
      [...bucket.objects.keys()].some((key) =>
        /^__gcs_tar__\/work\/[^/]+\/seg-int-00000\/l0\/00000$/.test(key),
      ),
    );
  });
});

describe('createTar concurrency', () => {
  it('bounds metadata, upload, and compose concurrency while preserving order', async () => {
    const bucket = new FakeBucket();
    const files = Array.from({ length: 100 }, (_, i) => `c-${i}.bin`);
    for (const name of files) bucket.objects.set(name, Buffer.from('x'));

    await createTar({
      bucket: /** @type {any} */ (bucket),
      files,
      targetKey: 'output.tar',
      validation: false,
    });

    assert.ok(
      bucket.maxInFlight.metadata <= METADATA_CONCURRENCY,
      `metadata concurrency ${bucket.maxInFlight.metadata} exceeds ${METADATA_CONCURRENCY}`,
    );
    assert.ok(
      bucket.maxInFlight.save <= UPLOAD_CONCURRENCY,
      `upload concurrency ${bucket.maxInFlight.save} exceeds ${UPLOAD_CONCURRENCY}`,
    );
    assert.ok(
      bucket.maxInFlight.combine <= COMPOSE_CONCURRENCY,
      `compose concurrency ${bucket.maxInFlight.combine} exceeds ${COMPOSE_CONCURRENCY}`,
    );
    assert.ok(bucket.maxInFlight.metadata > 1, 'metadata requests should overlap');
    assert.ok(bucket.maxInFlight.save > 1, 'uploads should overlap');
    assert.ok(bucket.maxInFlight.combine > 1, 'compose batches should overlap');

    const archive = bucket.objects.get('output.tar');
    assert.ok(archive);
    for (let i = 0; i < files.length; i++) {
      /** @type {string} */
      const entryName = archive
        .subarray(i * 1024, i * 1024 + 100)
        .toString('utf8')
        .replace(/\0.*$/, '');
      assert.equal(entryName, files[i]);
    }
  });

  it('applies user-provided per-phase concurrency limits', async () => {
    const bucket = new FakeBucket();
    const files = Array.from({ length: 100 }, (_, i) => `t-${i}.bin`);
    for (const name of files) bucket.objects.set(name, Buffer.from('x'));

    await createTar({
      bucket: /** @type {any} */ (bucket),
      files,
      targetKey: 'output.tar',
      concurrency: { metadata: 2, uploads: 3, compose: 4 },
      validation: false,
    });

    assert.equal(bucket.maxInFlight.metadata, 2);
    assert.equal(bucket.maxInFlight.save, 3);
    assert.equal(bucket.maxInFlight.combine, 4);
  });
});

describe('createTar largeFileSupport', () => {
  it('rejects entries of 8 GiB or larger when disabled', async () => {
    const bucket = new FakeBucket();
    bucket.sizes.set('big.bin', 8 * 1024 ** 3);

    await assert.rejects(
      createTar({
        bucket: /** @type {any} */ (bucket),
        files: ['big.bin'],
        targetKey: 'big.tar',
        largeFileSupport: false,
        validation: false,
      }),
      (err) => err instanceof TarGcsError && err.code === ErrCode.FILE_TOO_LARGE,
    );
  });
});
