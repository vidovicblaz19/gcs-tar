import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  encodeHeader,
  encodeLongLinkHeader,
  pad512,
  decomposeBits,
  PAD_SIZES,
} from '../src/tar.js';
import { resolveConfig } from '../src/config.js';
import { createTar } from '../src/index.js';
import { TarGcsError, ErrCode } from '../src/errors.js';
import { DEFAULT_CONCURRENCY } from '../src/concurrency.js';

const GIB = 1024 ** 3;

function bucketStub() {
  return {
    file() {},
    combine() {},
    getFiles() {},
  };
}

/**
 * @param {Buffer} header
 * @returns {number}
 */
function readSize(header) {
  if (header[124] === 0x80) {
    let size = 0;
    for (let i = 125; i < 136; i++) size = size * 256 + header[i];
    return size;
  }

  const octal = header.subarray(124, 136).toString('utf8').replace(/\0.*$/, '').trim();
  return parseInt(octal, 8);
}

/**
 * @param {Buffer} header
 */
function assertValidChecksum(header) {
  let sum = 8 * 0x20;
  for (let i = 0; i < 148; i++) sum += header[i];
  for (let i = 156; i < 512; i++) sum += header[i];

  const cksum = header.subarray(148, 156).toString('utf8').replace(/\0.*$/, '').trim();
  assert.equal(sum, parseInt(cksum, 8));
}

describe('encodeHeader', () => {
  it('creates a 512-byte buffer', () => {
    const h = encodeHeader({ name: 'hello.txt', size: 11 });
    assert.equal(h.length, 512);
  });

  it('sets the file name', () => {
    const h = encodeHeader({ name: 'hello.txt', size: 11 });
    const name = h.subarray(0, 100).toString('utf8').replace(/\0.*$/, '');
    assert.equal(name, 'hello.txt');
  });

  it('sets the file size as octal', () => {
    const h = encodeHeader({ name: 'f', size: 11 });
    const sizeStr = h.subarray(124, 136).toString('utf8').replace(/\0.*$/, '').trim();
    // 11 decimal = 13 octal, zero-padded to field width (12 chars incl null)
    assert.equal(parseInt(sizeStr, 8), 11);
  });

  it('has a valid checksum', () => {
    const h = encodeHeader({ name: 'x', size: 0, mtime: new Date(0) });
    const cksumStr = h.subarray(148, 156).toString('utf8').replace(/\0.*$/, '').trim();
    const expectedCksum = parseInt(cksumStr, 8);

    let sum = 8 * 0x20;
    for (let i = 0; i < 148; i++) sum += h[i];
    for (let i = 156; i < 512; i++) sum += h[i];
    assert.equal(sum, expectedCksum);
  });

  it('uses ustar magic', () => {
    const h = encodeHeader({ name: 'a', size: 0 });
    const magic = h.subarray(257, 263).toString('utf8');
    assert.equal(magic, 'ustar\0');
  });

  it('defaults mode to 0o644', () => {
    const h = encodeHeader({ name: 'a', size: 0 });
    const mode = h.subarray(100, 108).toString('utf8').replace(/\0.*$/, '').trim();
    assert.equal(parseInt(mode, 8), 0o644);
  });

  it('accepts custom mode', () => {
    const h = encodeHeader({ name: 'a', size: 0, mode: 0o755 });
    const mode = h.subarray(100, 108).toString('utf8').replace(/\0.*$/, '').trim();
    assert.equal(parseInt(mode, 8), 0o755);
  });
});

describe('encodeHeader large files', () => {
  it('uses octal below 8 GiB', () => {
    const h = encodeHeader({ name: 'big', size: 8 * GIB - 1, mtime: new Date(0) });

    assert.notEqual(h[124], 0x80);
    assert.equal(readSize(h), 8 * GIB - 1);
    assertValidChecksum(h);
  });

  it('uses GNU base-256 for entries of 8 GiB and above by default', () => {
    for (const size of [8 * GIB, 9 * GIB, 5 * 1024 * GIB]) {
      const h = encodeHeader({ name: 'big', size, mtime: new Date(0) });

      assert.equal(h[124], 0x80);
      assert.equal(readSize(h), size);
      assertValidChecksum(h);
    }
  });

  it('rejects large entries when largeFileSupport is disabled', () => {
    assert.doesNotThrow(() =>
      encodeHeader({ name: 'big', size: 8 * GIB - 1 }, { largeFileSupport: false }),
    );
    assert.throws(
      () => encodeHeader({ name: 'big', size: 8 * GIB }, { largeFileSupport: false }),
      (err) => err instanceof TarGcsError && err.code === ErrCode.FILE_TOO_LARGE,
    );
  });

  it('rejects invalid sizes', () => {
    for (const size of [-1, 1.5, Number.NaN]) {
      assert.throws(
        () => encodeHeader({ name: 'bad', size }),
        (err) => err instanceof TarGcsError && err.code === ErrCode.INVALID_SIZE,
      );
    }
  });
});

describe('encodeLongLinkHeader', () => {
  it('uses the UTF-8 byte length for the body size', () => {
    const path = 'é'.repeat(60);
    const h = encodeLongLinkHeader(path);

    assert.equal(h[156], 'L'.charCodeAt(0));
    assert.equal(readSize(h), Buffer.byteLength(path, 'utf8') + 1);
    assertValidChecksum(h);
  });
});

describe('resolveConfig largeFileSupport', () => {
  it('defaults to true', () => {
    const cfg = resolveConfig(
      /** @type {any} */ ({ bucket: bucketStub(), files: [], targetKey: 'archive.tar' }),
    );
    assert.equal(cfg.largeFileSupport, true);
  });

  it('can be disabled', () => {
    const cfg = resolveConfig(
      /** @type {any} */ ({
        bucket: bucketStub(),
        files: [],
        targetKey: 'archive.tar',
        largeFileSupport: false,
      }),
    );
    assert.equal(cfg.largeFileSupport, false);
  });
});

describe('resolveConfig validation', () => {
  /**
   * @param {Record<string, unknown>} overrides
   * @param {string} [field]
   */
  function expectInvalid(overrides, field) {
    const opts = {
      bucket: bucketStub(),
      files: [],
      targetKey: 'archive.tar',
      ...overrides,
    };

    assert.throws(
      () => resolveConfig(/** @type {any} */ (opts)),
      (err) => {
        assert.ok(err instanceof TarGcsError, 'expected a TarGcsError');
        assert.equal(err.code, ErrCode.INVALID_CONFIG);
        if (field !== undefined) assert.equal(err.detail.field, field);
        return true;
      },
    );
  }

  it('reports all missing required fields', () => {
    assert.throws(
      () => resolveConfig(/** @type {any} */ ({})),
      (err) => {
        assert.ok(err instanceof TarGcsError);
        assert.equal(err.code, ErrCode.INVALID_CONFIG);
        assert.deepEqual(err.detail.missing, ['bucket', 'files', 'targetKey']);
        return true;
      },
    );
  });

  it('rejects a non-string or empty targetKey', () => {
    expectInvalid({ targetKey: '' }, 'targetKey');
    expectInvalid({ targetKey: 42 }, 'targetKey');
    expectInvalid({ targetKey: null }, 'targetKey');
  });

  it('rejects a non-array files value', () => {
    expectInvalid({ files: 'file.txt' }, 'files');
  });

  it('rejects non-bucket-shaped bucket values', () => {
    expectInvalid({ bucket: {} }, 'bucket');
    expectInvalid({ bucket: { file() {} } }, 'bucket');
    expectInvalid({ bucket: 'bucket' }, 'bucket');
    expectInvalid({ bucket: [] }, 'bucket');
  });

  it('rejects non-boolean behavior flags', () => {
    for (const field of ['lowMemory', 'validation', 'largeFileSupport']) {
      expectInvalid({ [field]: 'false' }, field);
      expectInvalid({ [field]: 1 }, field);
    }
  });

  it('rejects invalid prefixes', () => {
    expectInvalid({ workPrefix: 1 }, 'workPrefix');
    expectInvalid({ workPrefix: null }, 'workPrefix');
    expectInvalid({ workPrefix: '' }, 'workPrefix');
    expectInvalid({ padPrefix: {} }, 'padPrefix');
    expectInvalid({ padPrefix: '' }, 'padPrefix');
  });

  it('rejects invalid file entries', () => {
    expectInvalid({ files: [''] }, 'files[0]');
    expectInvalid({ files: [42] }, 'files[0]');
    expectInvalid({ files: [null] }, 'files[0]');
    expectInvalid({ files: [['nested']] }, 'files[0]');
  });

  it('rejects entries without a non-empty name', () => {
    expectInvalid({ files: [{ size: 1 }] }, 'files[0].name');
    expectInvalid({ files: [{ name: '' }] }, 'files[0].name');
    expectInvalid({ files: [{ name: 3 }] }, 'files[0].name');
  });

  it('rejects invalid sizes', () => {
    for (const size of [
      -1,
      1.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.MAX_SAFE_INTEGER + 1,
      '1',
    ]) {
      expectInvalid({ files: [{ name: 'a', size }] }, 'files[0].size');
    }
  });

  it('rejects invalid mtimes', () => {
    expectInvalid({ files: [{ name: 'a', mtime: new Date('not-a-date') }] }, 'files[0].mtime');
    expectInvalid({ files: [{ name: 'a', mtime: '2026-01-01' }] }, 'files[0].mtime');
  });

  it('accepts valid bucket, file specs, prefixes, and boolean flags', () => {
    const files = ['a.txt', { name: 'b.txt', size: 0, mtime: new Date(0) }];
    const cfg = resolveConfig(
      /** @type {any} */ ({
        bucket: bucketStub(),
        files,
        targetKey: 'archive.tar',
        workPrefix: 'work',
        padPrefix: 'pads/',
        lowMemory: false,
        validation: true,
        largeFileSupport: false,
      }),
    );

    assert.equal(cfg.targetKey, 'archive.tar');
    assert.deepEqual(cfg.files, files);
    assert.equal(cfg.workPrefix, 'work/');
    assert.equal(cfg.padPrefix, 'pads/');
    assert.equal(cfg.lowMemory, false);
    assert.equal(cfg.validation, true);
    assert.equal(cfg.largeFileSupport, false);
  });

  it('resolves concurrency defaults, scalar, and per-phase values', () => {
    const base = { bucket: bucketStub(), files: [], targetKey: 'archive.tar' };

    assert.deepEqual(
      resolveConfig(/** @type {any} */ (base)).concurrency,
      { ...DEFAULT_CONCURRENCY },
    );
    assert.deepEqual(
      resolveConfig(/** @type {any} */ ({ ...base, concurrency: 4 })).concurrency,
      { metadata: 4, uploads: 4, compose: 4 },
    );
    assert.deepEqual(
      resolveConfig(
        /** @type {any} */ ({ ...base, concurrency: { metadata: 32, compose: 2 } }),
      ).concurrency,
      { metadata: 32, uploads: DEFAULT_CONCURRENCY.uploads, compose: 2 },
    );
  });

  it('rejects invalid concurrency values', () => {
    for (const concurrency of [0, -1, 1.5, '4', null, []]) {
      expectInvalid({ concurrency }, 'concurrency');
    }

    expectInvalid({ concurrency: { uploads: 0 } }, 'concurrency.uploads');
    expectInvalid({ concurrency: { metadata: -2 } }, 'concurrency.metadata');
    expectInvalid({ concurrency: { compose: 2.5 } }, 'concurrency.compose');
    expectInvalid({ concurrency: { metadata: '4' } }, 'concurrency.metadata');
    expectInvalid({ concurrency: { parallel: 4 } }, 'concurrency.parallel');
  });
});

describe('resolveConfig reserved prefixes', () => {
  /**
   * @param {Record<string, unknown>} [overrides]
   */
  function resolve(overrides = {}) {
    return resolveConfig(
      /** @type {any} */ ({
        bucket: bucketStub(),
        files: [],
        targetKey: 'archives/output.tar',
        ...overrides,
      }),
    );
  }

  /**
   * @param {Record<string, unknown>} overrides
   */
  function expectTargetRejected(overrides) {
    assert.throws(
      () => resolve(overrides),
      (err) => {
        assert.ok(err instanceof TarGcsError, 'expected a TarGcsError');
        assert.equal(err.code, ErrCode.INVALID_CONFIG);
        assert.equal(err.detail.field, 'targetKey');
        return true;
      },
    );
  }

  it('defaults work and pad prefixes under the reserved root', () => {
    const cfg = resolve();
    assert.equal(cfg.workPrefix, '__gcs_tar__/work/');
    assert.equal(cfg.padPrefix, '__gcs_tar__/pads/');
  });

  it('normalizes custom prefixes and derives pads for custom workPrefix', () => {
    const derived = resolve({ workPrefix: 'custom/work' });
    assert.equal(derived.workPrefix, 'custom/work/');
    assert.equal(derived.padPrefix, 'custom/work-pad/');

    const explicit = resolve({ workPrefix: 'custom/work', padPrefix: 'custom/pads' });
    assert.equal(explicit.workPrefix, 'custom/work/');
    assert.equal(explicit.padPrefix, 'custom/pads/');
  });

  it('keeps the default pad prefix when workPrefix normalizes to the default', () => {
    const cfg = resolve({ workPrefix: '__gcs_tar__/work' });
    assert.equal(cfg.workPrefix, '__gcs_tar__/work/');
    assert.equal(cfg.padPrefix, '__gcs_tar__/pads/');
  });

  it('rejects targets inside default work and pad prefixes', () => {
    expectTargetRejected({ targetKey: '__gcs_tar__/work/run/archive.tar' });
    expectTargetRejected({ targetKey: '__gcs_tar__/work/archive.tar' });
    expectTargetRejected({ targetKey: '__gcs_tar__/work' });
    expectTargetRejected({ targetKey: '__gcs_tar__/pads/archive.tar' });
    expectTargetRejected({ targetKey: '__gcs_tar__/pads' });
  });

  it('rejects bare and trailing reserved root targets', () => {
    expectTargetRejected({ targetKey: '__gcs_tar__' });
    expectTargetRejected({ targetKey: '__gcs_tar__/' });
    expectTargetRejected({ targetKey: '__gcs_tar__/archive.tar' });
  });

  it('rejects targets inside custom and derived prefixes and reserved root', () => {
    expectTargetRejected({
      workPrefix: 'custom/work/',
      padPrefix: 'custom/pads/',
      targetKey: 'custom/work/archive.tar',
    });
    expectTargetRejected({
      workPrefix: 'custom/work/',
      padPrefix: 'custom/pads/',
      targetKey: 'custom/pads/archive.tar',
    });
    expectTargetRejected({
      workPrefix: 'custom/work/',
      padPrefix: 'custom/pads/',
      targetKey: '__gcs_tar__/archive.tar',
    });
    expectTargetRejected({
      workPrefix: 'custom/work',
      targetKey: 'custom/work-pad/archive.tar',
    });
  });

  it('allows unrelated targets and prefix lookalikes', () => {
    assert.equal(resolve({ targetKey: 'archives/output.tar' }).targetKey, 'archives/output.tar');
    assert.equal(
      resolve({ targetKey: '__gcs_tar__backup/archive.tar' }).targetKey,
      '__gcs_tar__backup/archive.tar',
    );
    assert.equal(
      resolve({
        workPrefix: 'custom/work',
        padPrefix: 'custom/pads',
        targetKey: 'custom/work-archive.tar',
      }).targetKey,
      'custom/work-archive.tar',
    );
  });

  it('rejects invalid targets before making any bucket call', async () => {
    /** @type {string[]} */
    const bucketCalls = [];
    const bucket = {
      file() {
        bucketCalls.push('file');
      },
      combine() {
        bucketCalls.push('combine');
      },
      getFiles() {
        bucketCalls.push('getFiles');
      },
    };

    await assert.rejects(
      createTar({
        bucket: /** @type {any} */ (bucket),
        files: [],
        targetKey: '__gcs_tar__/work/run/archive.tar',
      }),
      (err) => {
        assert.ok(err instanceof TarGcsError);
        assert.equal(err.code, ErrCode.INVALID_CONFIG);
        assert.equal(err.detail.field, 'targetKey');
        return true;
      },
    );
    assert.deepEqual(bucketCalls, []);
  });

  it('rejects invalid config before calling bucket methods', async () => {
    /** @type {string[]} */
    const bucketCalls = [];
    const bucket = {
      file() {
        bucketCalls.push('file');
      },
      combine() {
        bucketCalls.push('combine');
      },
      getFiles() {
        bucketCalls.push('getFiles');
      },
    };

    await assert.rejects(
      createTar({
        bucket: /** @type {any} */ (bucket),
        files: [],
        targetKey: 'archive.tar',
        lowMemory: /** @type {any} */ ('false'),
      }),
      (err) => {
        assert.ok(err instanceof TarGcsError);
        assert.equal(err.code, ErrCode.INVALID_CONFIG);
        assert.equal(err.detail.field, 'lowMemory');
        return true;
      },
    );
    assert.deepEqual(bucketCalls, []);
  });
});

describe('ErrCode', () => {
  it('is frozen so codes cannot be changed or extended', () => {
    assert.equal(Object.isFrozen(ErrCode), true);
    const mutable = /** @type {any} */ (ErrCode);

    assert.throws(() => {
      mutable.INVALID_CONFIG = 'ERR_CHANGED';
    }, TypeError);
    assert.throws(() => {
      mutable.UNKNOWN = 'ERR_UNKNOWN';
    }, TypeError);

    assert.equal(ErrCode.INVALID_CONFIG, 'ERR_INVALID_CONFIG');
    assert.equal('UNKNOWN' in ErrCode, false);
  });
});

describe('pad512', () => {
  it('returns same number if already aligned', () => {
    assert.equal(pad512(512), 512);
    assert.equal(pad512(1024), 1024);
    assert.equal(pad512(0), 0);
  });

  it('rounds up to next 512 boundary', () => {
    assert.equal(pad512(1), 512);
    assert.equal(pad512(500), 512);
    assert.equal(pad512(513), 1024);
    assert.equal(pad512(1000), 1024);
  });

  it('handles sizes above the 32-bit boundary', () => {
    const gib = 1024 ** 3;

    assert.equal(pad512(2 * gib - 1), 2 * gib);
    assert.equal(pad512(2 * gib), 2 * gib);
    assert.equal(pad512(2 * gib + 1), 2 * gib + 512);
    assert.equal(pad512(3 * gib), 3 * gib);
    assert.equal(pad512(4 * gib), 4 * gib);
    assert.equal(pad512(5 * 1024 * gib), 5 * 1024 * gib);
  });
});

describe('PAD_SIZES', () => {
  it('contains powers of 2 from 1 to 512', () => {
    assert.deepEqual(PAD_SIZES, [1, 2, 4, 8, 16, 32, 64, 128, 256, 512]);
  });

  it('sums to enough for any padding 1-511', () => {
    const total = PAD_SIZES.reduce((a, b) => a + b, 0);
    assert.equal(total, 1023);
  });
});

describe('decomposeBits', () => {
  it('returns empty for 0', () => {
    assert.deepEqual(decomposeBits(0), []);
  });

  it('decomposes power of 2 into itself', () => {
    assert.deepEqual(decomposeBits(64), [64]);
    assert.deepEqual(decomposeBits(512), [512]);
  });

  it('decomposes composite numbers', () => {
    assert.deepEqual(decomposeBits(100), [64, 32, 4]);
    assert.deepEqual(decomposeBits(255), [128, 64, 32, 16, 8, 4, 2, 1]);
    assert.deepEqual(decomposeBits(511), [256, 128, 64, 32, 16, 8, 4, 2, 1]);
  });

  it('all decompositions sum to the input', () => {
    for (let n = 1; n <= 511; n++) {
      const bits = decomposeBits(n);
      const sum = bits.reduce((a, b) => a + b, 0);
      assert.equal(sum, n);
    }
  });
});
