import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createTar } from '../src/index.js';
import { FakeBucket } from './fake-gcs.js';

describe('createTar pad cache', () => {
  /**
   * @param {number} size
   * @returns {number}
   */
  function padSize(size) {
    return (512 - (size % 512)) % 512;
  }

  it('checks and composes each distinct pad size once per run', async () => {
    const bucket = new FakeBucket();
    const sizes = [1, 2, 3, 511, 512, 1000];
    const files = sizes.map((size, i) => {
      const name = `pad-${i}.bin`;
      bucket.objects.set(name, Buffer.alloc(size));
      return name;
    });
    const expectedPads = new Set(sizes.map(padSize).filter((size) => size > 0));

    await createTar({
      bucket: /** @type {any} */ (bucket),
      files,
      targetKey: 'output.tar',
      validation: false,
    });

    assert.equal(expectedPads.size, 5);
    assert.equal(bucket.existsCalls.length, expectedPads.size);
    assert.equal(new Set(bucket.existsCalls).size, expectedPads.size);

    const padCombines = bucket.combineTargets.filter((key) =>
      key.startsWith('__gcs_tar__/pads/sz/'),
    );
    assert.equal(padCombines.length, expectedPads.size);
    assert.equal(new Set(padCombines).size, expectedPads.size);
    assert.equal(bucket.deleteCalls.length, 0);
  });

  it('shares the cache across lowMemory pages', async () => {
    const bucket = new FakeBucket();
    const files = Array.from({ length: 510 }, (_, i) => `page-${i}.bin`);
    for (const name of files) bucket.objects.set(name, Buffer.from('x'));

    await createTar({
      bucket: /** @type {any} */ (bucket),
      files,
      targetKey: 'output.tar',
      lowMemory: true,
      validation: false,
    });

    assert.deepEqual(bucket.existsCalls, ['__gcs_tar__/pads/sz/511']);
    const padCombines = bucket.combineTargets.filter((key) =>
      key.startsWith('__gcs_tar__/pads/sz/'),
    );
    assert.equal(padCombines.length, 1);
  });

  it('does not share pad lookups between runs', async () => {
    const bucket = new FakeBucket();
    bucket.objects.set('file.bin', Buffer.from('x'));

    for (let i = 0; i < 2; i++) {
      await createTar({
        bucket: /** @type {any} */ (bucket),
        files: ['file.bin'],
        targetKey: `output-${i}.tar`,
        validation: false,
      });
    }

    assert.deepEqual(bucket.existsCalls, [
      '__gcs_tar__/pads/sz/511',
      '__gcs_tar__/pads/sz/511',
    ]);
  });

  it('reuses existing base and composed pads across runs', async () => {
    const bucket = new FakeBucket();
    bucket.objects.set('file.bin', Buffer.from('x'));

    await createTar({
      bucket: /** @type {any} */ (bucket),
      files: ['file.bin'],
      targetKey: 'output-0.tar',
      validation: false,
    });
    const saveCount = bucket.saveCalls.length;

    await createTar({
      bucket: /** @type {any} */ (bucket),
      files: ['file.bin'],
      targetKey: 'output-1.tar',
      validation: false,
    });

    const newSaves = bucket.saveCalls.slice(saveCount);
    assert.deepEqual(
      newSaves.filter((key) => key.startsWith('__gcs_tar__/pads/')),
      [],
    );
    assert.equal(bucket.deleteCalls.length, 0);
  });

  it('recreates pads after lifecycle expiry removes them', async () => {
    const bucket = new FakeBucket();
    bucket.objects.set('file.bin', Buffer.from('x'));

    await createTar({
      bucket: /** @type {any} */ (bucket),
      files: ['file.bin'],
      targetKey: 'output-before.tar',
      validation: false,
    });

    assert.ok(bucket.objects.has('__gcs_tar__/pads/512'));
    assert.ok(bucket.objects.has('__gcs_tar__/pads/sz/511'));

    for (const key of [...bucket.objects.keys()]) {
      if (key.startsWith('__gcs_tar__/')) bucket.objects.delete(key);
    }
    const saveCount = bucket.saveCalls.length;

    await createTar({
      bucket: /** @type {any} */ (bucket),
      files: ['file.bin'],
      targetKey: 'output-after.tar',
      validation: false,
    });

    const recreatedSaves = bucket.saveCalls.slice(saveCount);
    assert.ok(recreatedSaves.includes('__gcs_tar__/pads/512'));
    assert.ok(bucket.objects.has('__gcs_tar__/pads/512'));
    assert.ok(bucket.objects.has('__gcs_tar__/pads/sz/511'));
    assert.ok(bucket.objects.has('output-after.tar'));
    assert.equal(bucket.deleteCalls.length, 0);
  });
});
