import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createTar } from '../src/index.js';
import { TarGcsError, ErrCode } from '../src/errors.js';

class FakeFile {
  /**
   * @param {FakeBucket} bucket
   * @param {string} name
   */
  constructor(bucket, name) {
    this.bucket = bucket;
    this.name = name;
  }

  /**
   * @param {Buffer} data
   * @param {object} [opts]
   */
  async save(data, opts) {
    this.bucket.objects.set(this.name, Buffer.from(data));
    return [this];
  }

  async exists() {
    this.bucket.existsCalls.push(this.name);
    return [this.bucket.objects.has(this.name)];
  }

  async getMetadata() {
    const data = this.bucket.objects.get(this.name);
    const size = this.bucket.sizes.get(this.name) ?? data?.length;
    if (size == null) {
      const err = new Error(`Not found: ${this.name}`);
      // @ts-expect-error test fake
      err.code = 404;
      throw err;
    }
    return [{
      name: this.name,
      size: String(size),
      updated: this.bucket.updated,
      crc32c: '',
    }];
  }
}

class FakeBucket {
  constructor() {
    /** @type {Map<string, Buffer>} */
    this.objects = new Map();
    /** @type {Map<string, number>} */
    this.sizes = new Map();
    /** @type {string[][]} */
    this.combineCalls = [];
    /** @type {string[]} */
    this.combineTargets = [];
    this.maxCombineSources = 0;
    /** @type {{ prefix?: string, force?: boolean }[]} */
    this.deleteCalls = [];
    /** @type {string[]} */
    this.existsCalls = [];
    this.updated = new Date('2026-01-01T00:00:00Z');
  }

  /**
   * @param {string} name
   */
  file(name) {
    return new FakeFile(this, name);
  }

  /**
   * @param {{ prefix?: string, autoPaginate?: boolean }} [query]
   */
  async getFiles(query = {}) {
    const prefix = query.prefix ?? '';
    const files = [...this.objects.keys()]
      .filter((name) => name.startsWith(prefix))
      .sort()
      .map((name) => this.file(name));
    return [files];
  }

  /**
   * @param {(string|FakeFile)[]} sources
   * @param {string|FakeFile} destination
   */
  async combine(sources, destination) {
    const names = sources.map((source) => (typeof source === 'string' ? source : source.name));
    this.combineCalls.push(names);
    this.maxCombineSources = Math.max(this.maxCombineSources, names.length);
    assert.ok(names.length <= 32, `combine received ${names.length} sources`);

    const chunks = names.map((name) => {
      const data = this.objects.get(name);
      if (!data) throw new Error(`Missing compose source: ${name}`);
      return data;
    });

    const key = typeof destination === 'string' ? destination : destination.name;
    this.combineTargets.push(key);
    this.objects.set(key, Buffer.concat(chunks));
    return [this.file(key)];
  }

  /**
   * @param {{ prefix?: string, force?: boolean }} [query]
   */
  async deleteFiles(query = {}) {
    this.deleteCalls.push(query);
    const prefix = query.prefix ?? '';
    for (const name of [...this.objects.keys()]) {
      if (name.startsWith(prefix)) this.objects.delete(name);
    }
  }
}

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

describe('createTar cleanup', () => {
  it('deletes temporary objects with force: true', async () => {
    const bucket = new FakeBucket();
    bucket.objects.set('file.txt', Buffer.from('x'));

    await createTar({
      bucket: /** @type {any} */ (bucket),
      files: ['file.txt'],
      targetKey: 'output.tar',
      validation: false,
    });

    assert.ok(bucket.deleteCalls.length > 0);
    for (const call of bucket.deleteCalls) {
      assert.equal(call.force, true);
      assert.match(String(call.prefix), /^tmp\/gcs-tar\//);
    }
  });
});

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
      key.startsWith('tmp/gcs-tar-pad/sz/'),
    );
    assert.equal(padCombines.length, expectedPads.size);
    assert.equal(new Set(padCombines).size, expectedPads.size);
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

    assert.deepEqual(bucket.existsCalls, ['tmp/gcs-tar-pad/sz/511']);
    const padCombines = bucket.combineTargets.filter((key) =>
      key.startsWith('tmp/gcs-tar-pad/sz/'),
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
      'tmp/gcs-tar-pad/sz/511',
      'tmp/gcs-tar-pad/sz/511',
    ]);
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
