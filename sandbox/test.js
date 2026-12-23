import { Storage } from '@google-cloud/storage';
import { createTar } from 'gcs-tar';
import { readFile } from 'node:fs/promises';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));

// ---------------------------------------------------------------------------
// CONFIG — edit these or set the environment variables
// ---------------------------------------------------------------------------
const BUCKET = process.env.TAR_GCS_BUCKET || 'your-bucket-name';
const TARGET_KEY = process.env.TAR_GCS_TARGET || `gcs-tar-sandbox-${Date.now()}.tar`;

// List exact GCS object keys to include, or set TAR_GCS_FILES as a comma-separated
// list in the environment.
const FILES = process.env.TAR_GCS_FILES
  ? process.env.TAR_GCS_FILES
      .split(',')
      .map((name) => name.trim())
      .filter(Boolean)
  : [
      // 'path/to/file1.jpg',
      // 'another/prefix/doc.pdf',
      // 'completely/different/place/data.csv',
    ];

// Service account key: point GOOGLE_APPLICATION_CREDENTIALS at a key file,
// or place one at sandbox/service-account.json (ignored by git). When neither
// exists, Storage falls back to Application Default Credentials.
const credentialsPath =
  process.env.GOOGLE_APPLICATION_CREDENTIALS || resolve(__dirname, 'service-account.json');

// ---------------------------------------------------------------------------

async function createStorage() {
  try {
    const credentials = JSON.parse(await readFile(credentialsPath, 'utf8'));
    return new Storage({
      projectId: credentials.project_id,
      credentials,
    });
  } catch (err) {
    if (/** @type {any} */ (err).code !== 'ENOENT') throw err;
    return new Storage();
  }
}

async function main() {
  if (FILES.length === 0) {
    console.error(
      'No files configured. Edit sandbox/test.js and add keys to the FILES array or set TAR_GCS_FILES.',
    );
    process.exit(1);
  }

  const storage = await createStorage();

  const bucket = storage.bucket(BUCKET);

  console.log(`\nCreating tar "${TARGET_KEY}" from ${FILES.length} file(s) in bucket "${BUCKET}"...`);
  for (const f of FILES) console.log(`  ${f}`);
  console.log();

  const result = await createTar({
    bucket,
    files: FILES,
    targetKey: TARGET_KEY,
  });

  console.log('Done!');
  console.log('  key:    ', result.key);
  console.log('  size:   ', result.size, 'bytes');
  console.log('  crc32c: ', result.crc32c);

  console.log('\nDelete the tar when done:');
  console.log(`  gsutil rm gs://${BUCKET}/${TARGET_KEY}`);
}

main().catch((err) => {
  console.error('\nFAILED:', err.message);
  if (err.errors) {
    for (const e of err.errors) console.error('  -', e.message);
  }
  process.exit(1);
});
