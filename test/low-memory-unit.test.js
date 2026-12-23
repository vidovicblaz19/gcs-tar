import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createTar } from '../src/index.js';
import { resolveConfig } from '../src/config.js';
import { runArchive } from '../src/pipeline.js';
import { FakeBucket } from './fake-gcs.js';
import { asBucket, expectedArchive, FIXED_MTIME, seedObjects } from './helpers.js';

describe('createTar lowMemory', () => {
  it('composes pages in batches of at most 32 sources', async () => {
    const bucket = new FakeBucket();
    const files = Array.from(
      { length: 40 },
      (_, i) => `file-${String(i).padStart(3, '0')}.txt`,
    );

    for (const name of files) {
      bucket.objects.set(name, Buffer.from('x'));
    }

    const result = await createTar({
      bucket: /** @type {any} */ (bucket),
      files,
      targetKey: 'output.tar',
      lowMemory: true,
      validation: false,
    });

    assert.equal(result.key, 'output.tar');
    assert.equal(Number(result.size), files.length * 1024 + 1024);
    assert.ok(
      bucket.maxCombineSources <= 32,
      `expected max 32 compose sources, got ${bucket.maxCombineSources}`,
    );

    const archive = bucket.objects.get('output.tar');
    assert.ok(archive);

    const firstName = archive.subarray(0, 100).toString('utf8').replace(/\0.*$/, '');
    assert.equal(firstName, files[0]);

    const lastHeaderOffset = (files.length - 1) * 1024;
    const lastName = archive
      .subarray(lastHeaderOffset, lastHeaderOffset + 100)
      .toString('utf8')
      .replace(/\0.*$/, '');
    assert.equal(lastName, files[files.length - 1]);

    for (let i = archive.length - 1024; i < archive.length; i++) {
      assert.equal(archive[i], 0);
    }
  });

  it('creates an empty archive in lowMemory mode', async () => {
    const bucket = new FakeBucket();

    const result = await createTar({
      bucket: /** @type {any} */ (bucket),
      files: [],
      targetKey: 'empty.tar',
      lowMemory: true,
      validation: false,
    });

    assert.equal(result.key, 'empty.tar');
    assert.equal(Number(result.size), 1024);

    const archive = bucket.objects.get('empty.tar');
    assert.ok(archive);
    assert.equal(archive.length, 1024);
    assert.ok(archive.every((byte) => byte === 0));
  });
});

describe('createTar byte parity and deterministic runtime', () => {
  it('produces identical bytes in normal and paged lowMemory modes', async () => {
    const duplicateTime = new Date('2021-05-06T07:08:09Z');
    const entries = [
      { name: 'short.txt', content: 'hello world\n', mtime: FIXED_MTIME },
      {
        name: `long/${'n'.repeat(100)}.txt`,
        content: 'long-name-content',
        mtime: FIXED_MTIME,
      },
      {
        name: `multibyte/${'é'.repeat(60)}.bin`,
        content: Buffer.from([0, 1, 2, 3]),
        mtime: FIXED_MTIME,
      },
      { name: 'duplicate.txt', content: 'dup', mtime: FIXED_MTIME },
      { name: 'duplicate.txt', content: 'dup', mtime: duplicateTime },
    ];
    const files = entries.map((entry) => ({
      name: entry.name,
      size:
        typeof entry.content === 'string'
          ? Buffer.byteLength(entry.content)
          : entry.content.length,
      mtime: entry.mtime,
    }));

    const normalBucket = new FakeBucket();
    seedObjects(normalBucket, entries);
    const normalCfg = resolveConfig({
      bucket: asBucket(normalBucket),
      files,
      targetKey: 'archive.tar',
      validation: false,
    });
    await runArchive(normalCfg, { runToken: 'normal-run' });

    const lowMemBucket = new FakeBucket();
    seedObjects(lowMemBucket, entries);
    const lowMemCfg = resolveConfig({
      bucket: asBucket(lowMemBucket),
      files,
      targetKey: 'archive.tar',
      lowMemory: true,
      validation: false,
    });
    await runArchive(lowMemCfg, { pageSize: 2, runToken: 'lowmem-run' });

    const expected = expectedArchive(entries);
    const normalArchive = normalBucket.objects.get('archive.tar');
    const lowMemArchive = lowMemBucket.objects.get('archive.tar');
    assert.ok(normalArchive);
    assert.ok(lowMemArchive);
    assert.ok(normalArchive.equals(expected));
    assert.ok(lowMemArchive.equals(expected));

    assert.ok(normalBucket.objects.has('__gcs_tar__/work/normal-run/headers/000000'));
    assert.ok(lowMemBucket.objects.has('__gcs_tar__/work/lowmem-run/headers/000000'));
    assert.ok(lowMemBucket.objects.has('__gcs_tar__/work/lowmem-run/seg-00000'));
    assert.ok(lowMemBucket.objects.has('__gcs_tar__/work/lowmem-run/seg-00002'));
  });

  it('rejects invalid internal runtime page sizes and tokens', async () => {
    const bucket = new FakeBucket();
    const cfg = resolveConfig({
      bucket: asBucket(bucket),
      files: [],
      targetKey: 'archive.tar',
    });

    await assert.rejects(
      runArchive(cfg, { pageSize: 0 }),
      (err) => err instanceof RangeError && /pageSize/.test(err.message),
    );
    await assert.rejects(
      runArchive(cfg, { runToken: '' }),
      (err) => err instanceof RangeError && /runToken/.test(err.message),
    );
  });
});
