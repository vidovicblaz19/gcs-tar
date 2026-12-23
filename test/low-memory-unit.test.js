import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createTar } from '../src/index.js';
import { TarGcsError, ErrCode } from '../src/errors.js';
import {
  METADATA_CONCURRENCY,
  UPLOAD_CONCURRENCY,
  COMPOSE_CONCURRENCY,
} from '../src/concurrency.js';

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
    return this.bucket.track('save', async () => {
      this.bucket.saveCalls.push(this.name);
      this.bucket.objects.set(this.name, Buffer.from(data));
      return [this];
    });
  }

  async exists() {
    this.bucket.existsCalls.push(this.name);
    return [this.bucket.objects.has(this.name)];
  }

  async getMetadata() {
    return this.bucket.track('metadata', async () => {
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
    });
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
    this.saveCalls = [];
    /** @type {string[]} */
    this.existsCalls = [];
    /** @type {((sources: string[], destination: string) => Error | null) | null} */
    this.failCombine = null;
    /** @type {Record<'metadata'|'save'|'combine', number>} */
    this.inFlight = { metadata: 0, save: 0, combine: 0 };
    /** @type {Record<'metadata'|'save'|'combine', number>} */
    this.maxInFlight = { metadata: 0, save: 0, combine: 0 };
    this.updated = new Date('2026-01-01T00:00:00Z');
  }

  /**
   * Track and delay one fake operation so concurrency limits are observable.
   *
   * @template T
   * @param {'metadata'|'save'|'combine'} kind
   * @param {() => Promise<T>} fn
   * @returns {Promise<T>}
   */
  async track(kind, fn) {
    this.inFlight[kind]++;
    this.maxInFlight[kind] = Math.max(this.maxInFlight[kind], this.inFlight[kind]);
    await new Promise((resolve) => setImmediate(resolve));
    try {
      return await fn();
    } finally {
      this.inFlight[kind]--;
    }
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
    return this.track('combine', async () => {
      const names = sources.map((source) => (typeof source === 'string' ? source : source.name));
      this.combineCalls.push(names);
      this.maxCombineSources = Math.max(this.maxCombineSources, names.length);
      assert.ok(names.length <= 32, `combine received ${names.length} sources`);

      const key = typeof destination === 'string' ? destination : destination.name;
      const injected = this.failCombine?.(names, key);
      if (injected) throw injected;

      const chunks = names.map((name) => {
        const data = this.objects.get(name);
        if (!data) throw new Error(`Missing compose source: ${name}`);
        return data;
      });

      this.combineTargets.push(key);
      this.objects.set(key, Buffer.concat(chunks));
      return [this.file(key)];
    });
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
    bucket.failCombine = (_sources, destination) =>
      destination.endsWith('/l0/00001') ? injected : null;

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
    bucket.failCombine = (_sources, destination) =>
      destination.endsWith('/l1/00001') ? injected : null;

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
    bucket.failCombine = (_sources, destination) =>
      destination.includes('/seg-int-00000/l0/00001') ? new Error('batch failed') : null;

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
