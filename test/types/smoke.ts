// Verifies the published type declarations resolve and expose the public API.
// Run with `npm run test:types` after `npm run build:types`.
import {
  createTar,
  TarGcsError,
  ErrCode,
  type ErrCodeValue,
  type TarFileSpec,
  type TarGcsConfig,
} from 'gcs-tar';
import type { Bucket } from '@google-cloud/storage';

const bucket = null as unknown as Bucket;

const spec: TarFileSpec = { name: 'a/b.txt', size: 3, mtime: new Date(0) };
const config: TarGcsConfig = {
  bucket,
  files: ['a/b.txt', spec],
  targetKey: 'archive.tar',
};

const code: ErrCodeValue = ErrCode.INVALID_SIZE;
const error = new TarGcsError('boom', {
  code: ErrCode.INVALID_CONFIG,
  detail: { cause: 'test' },
});
const detail: Record<string, unknown> = error.detail;

export async function smoke(): Promise<string> {
  const { key, size, crc32c } = await createTar(config);
  return `${key}:${size}:${crc32c}:${code}:${detail.cause}`;
}
