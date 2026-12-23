import { encodeHeader, encodeLongLinkHeader, pad512 } from '../src/tar.js';

export const FIXED_MTIME = new Date('2026-01-01T00:00:00Z');

/**
 * @typedef {object} TestEntry
 * @property {string} name
 * @property {string|Buffer} content
 * @property {Date} [mtime]
 */

/**
 * @param {unknown} bucket
 * @returns {any}
 */
export function asBucket(bucket) {
  return bucket;
}

/**
 * @param {import('./fake-gcs.js').FakeBucket} bucket
 * @param {TestEntry[]} entries
 */
export function seedObjects(bucket, entries) {
  for (const entry of entries) {
    const content =
      typeof entry.content === 'string' ? Buffer.from(entry.content) : Buffer.from(entry.content);
    bucket.objects.set(entry.name, content);
    if (entry.mtime) {
      bucket.setMetadata(entry.name, { updated: entry.mtime });
    }
  }
}

/**
 * Build the exact expected tar bytes for fixture entries.
 *
 * @param {TestEntry[]} entries
 * @returns {Buffer}
 */
export function expectedArchive(entries) {
  /** @type {Buffer[]} */
  const parts = [];

  for (const entry of entries) {
    const content =
      typeof entry.content === 'string' ? Buffer.from(entry.content) : Buffer.from(entry.content);
    const mtime = entry.mtime ?? FIXED_MTIME;
    const nameBytes = Buffer.byteLength(entry.name, 'utf8');

    if (nameBytes >= 100) {
      parts.push(encodeLongLinkHeader(entry.name));
      const bodyLen = pad512(nameBytes + 1);
      const body = Buffer.alloc(bodyLen);
      body.write(entry.name + '\0', 0, 'utf8');
      parts.push(body);
    }

    parts.push(
      encodeHeader({
        name: entry.name,
        size: content.length,
        mtime,
      }),
    );
    parts.push(content);

    const padLen = pad512(content.length) - content.length || 0;
    if (padLen > 0) parts.push(Buffer.alloc(padLen));
  }

  parts.push(Buffer.alloc(1024));
  return Buffer.concat(parts);
}
