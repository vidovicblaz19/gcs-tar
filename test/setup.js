import { Storage } from '@google-cloud/storage';

// fake-gcs-server creates this bucket automatically
const BUCKET = 'test-bucket';

// Minimal unauthenticated auth client for the emulator. @google-cloud/storage
// v7 and v8 skip authentication for custom endpoints automatically; v9 requires
// an explicit auth client (and has regressions around custom endpoints and
// emulator auth). Delegating to the transport's adapter keeps this compatible
// with all supported majors.
const emulatorAuthClient = {
  universeDomain: 'googleapis.com',
  /**
   * @param {any} opts
   */
  async request(opts) {
    if (typeof opts.adapter !== 'function') {
      throw new Error('Expected the storage transport to provide a request adapter.');
    }
    return opts.adapter(opts);
  },
};

const storage = new Storage({
  apiEndpoint: 'http://localhost:4443',
  projectId: 'test-project',
  authClient: /** @type {any} */ (emulatorAuthClient),
});

/**
 * @param {string} name
 * @param {string | Buffer} content
 */
export async function upload(name, content) {
  const file = storage.bucket(BUCKET).file(name);
  await file.save(typeof content === 'string' ? Buffer.from(content) : content, {
    resumable: false,
    validation: false,
  });
}

/**
 * @param {Buffer} buffer
 * @returns {Buffer}
 */
export function unpad512(buffer) {
  // tar entries are padded to 512B boundaries; the trailing zeros in
  // the last block come from the end-of-archive marker, not from
  // file padding.  We just return the raw buffer for size checks.
  return buffer;
}

export { storage, BUCKET };
