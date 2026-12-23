import assert from 'node:assert/strict';
import { MAX_COMPOSE_SOURCES } from '../src/limits.js';

/**
 * @typedef {object} FakeFailureHooks
 * @property {(name: string) => Error | undefined} [getMetadata]
 * @property {(name: string, data: Buffer) => Error | undefined} [save]
 * @property {(name: string) => Error | undefined} [exists]
 * @property {(query: { prefix?: string, autoPaginate?: boolean }) => Error | undefined} [getFiles]
 * @property {(sources: string[], destination: string) => Error | undefined} [combine]
 */

export class FakeFile {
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
   * @param {object} [_opts]
   */
  async save(data, _opts) {
    return this.bucket.track('save', async () => {
      this.bucket.saveCalls.push(this.name);
      const failure = this.bucket.failureHooks.save?.(this.name, data);
      if (failure) throw failure;
      this.bucket.objects.set(this.name, Buffer.from(data));
      return [this];
    });
  }

  async exists() {
    this.bucket.existsCalls.push(this.name);
    const failure = this.bucket.failureHooks.exists?.(this.name);
    if (failure) throw failure;
    return [this.bucket.objects.has(this.name)];
  }

  async getMetadata() {
    return this.bucket.track('metadata', async () => {
      this.bucket.metadataCalls.push(this.name);
      const failure = this.bucket.failureHooks.getMetadata?.(this.name);
      if (failure) throw failure;

      const data = this.bucket.objects.get(this.name);
      const size = this.bucket.sizes.get(this.name) ?? data?.length;
      if (size == null) {
        const err = new Error(`Not found: ${this.name}`);
        // @ts-expect-error test fake
        err.code = 404;
        throw err;
      }
      /** @type {Record<string, unknown>} */
      const metadata = {
        name: this.name,
        size: String(size),
        updated: this.bucket.updated,
        crc32c: '',
      };
      Object.assign(metadata, this.bucket.metadata.get(this.name) ?? {});
      return [metadata];
    });
  }
}

export class FakeBucket {
  constructor() {
    /** @type {Map<string, Buffer>} */
    this.objects = new Map();
    /** @type {Map<string, number>} */
    this.sizes = new Map();
    /** @type {Map<string, Record<string, unknown>>} */
    this.metadata = new Map();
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
    /** @type {string[]} */
    this.metadataCalls = [];
    /** @type {{ prefix?: string, autoPaginate?: boolean }[]} */
    this.getFilesCalls = [];
    /** @type {FakeFailureHooks} */
    this.failureHooks = {};
    /** @type {Record<'metadata'|'save'|'combine', number>} */
    this.inFlight = { metadata: 0, save: 0, combine: 0 };
    /** @type {Record<'metadata'|'save'|'combine', number>} */
    this.maxInFlight = { metadata: 0, save: 0, combine: 0 };
    this.updated = new Date('2026-01-01T00:00:00Z');
  }

  /**
   * @param {string} name
   * @param {Record<string, unknown>} metadata
   */
  setMetadata(name, metadata) {
    this.metadata.set(name, metadata);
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
    this.getFilesCalls.push(query);
    const failure = this.failureHooks.getFiles?.(query);
    if (failure) throw failure;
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
      assert.ok(
        names.length <= MAX_COMPOSE_SOURCES,
        `combine received ${names.length} sources`,
      );

      const key = typeof destination === 'string' ? destination : destination.name;
      const injected = this.failureHooks.combine?.(names, key);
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
