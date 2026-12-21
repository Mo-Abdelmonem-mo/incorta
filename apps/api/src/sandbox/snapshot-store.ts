import { createHash, createHmac } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { APP_CONFIG, type AppConfig } from '../config/app-config.js';

const REGION = 'us-east-1';
const REQUEST_TIMEOUT_MS = 120_000;
/** Keys asked for in one listing request; the most the protocol gives. */
const LIST_PAGE = 1000;

const sha256 = (data: Uint8Array | string): string => createHash('sha256').update(data).digest('hex');
const hmac = (key: Uint8Array | string, data: string): Buffer => createHmac('sha256', key).update(data).digest();

const encode = (value: string): string => encodeURIComponent(value).replace(/[!'()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);

/** Object keys are made here from identifiers, but are still encoded as the signature expects. */
const encodePath = (path: string): string => path.split('/').map(encode).join('/');

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const unescapeXml = (value: string): string =>
  value.replace(/&(?:#x([0-9a-fA-F]{1,6})|#(\d{1,7})|(amp|lt|gt|quot|apos));/g, (_, hex: string | undefined, decimal: string | undefined, name: string | undefined) => {
    if (name !== undefined) return ENTITIES[name] ?? '';
    const code = Number.parseInt(hex ?? decimal ?? '', hex === undefined ? 10 : 16);
    return code <= 0x10ffff ? String.fromCodePoint(code) : '';
  });

export interface StoredObject {
  key: string;
  /** Undefined when the store did not say, or said something that is not a time. */
  lastModified: Date | undefined;
}

export class SnapshotStoreError extends Error {
  constructor(readonly status: number | undefined) {
    super(status === undefined ? 'object storage did not answer' : `object storage answered ${status}`);
    this.name = 'SnapshotStoreError';
  }
}

/**
 * Stores workspace snapshots in S3-compatible object storage (MinIO locally).
 *
 * It speaks the five requests it needs, signed with AWS Signature Version 4, to one endpoint
 * that comes from the host configuration and nothing else: no request can name another host.
 * Only the API process holds the storage credential; a sandbox cannot reach the store at all.
 */
@Injectable()
export class SnapshotStore {
  private readonly store: NonNullable<AppConfig['objectStore']> | undefined;
  private bucketReady = false;

  constructor(@Inject(APP_CONFIG) config: AppConfig) {
    this.store = config.objectStore;
  }

  /** False when no object storage is configured: nothing is snapshotted and nothing is stopped for idleness. */
  get configured(): boolean {
    return this.store !== undefined;
  }

  async put(key: string, body: Uint8Array): Promise<void> {
    await this.ensureBucket();
    const response = await this.request('PUT', key, body);
    if (!response.ok) throw new SnapshotStoreError(response.status);
    await response.arrayBuffer();
  }

  /** The object's bytes, or undefined when there is no such object. */
  async get(key: string): Promise<Uint8Array | undefined> {
    const response = await this.request('GET', key);
    if (response.status === 404) return undefined;
    if (!response.ok) throw new SnapshotStoreError(response.status);
    return new Uint8Array(await response.arrayBuffer());
  }

  /** Deleting an object that is not there is not an error. */
  async delete(key: string): Promise<void> {
    const response = await this.request('DELETE', key);
    if (!response.ok && response.status !== 404) throw new SnapshotStoreError(response.status);
  }

  /**
   * The objects whose key starts with the prefix, in key order, beginning after `after` when it
   * is given. At most `limit` are returned; `truncated` says that there are more after the last.
   * A bucket that does not exist yet holds nothing.
   */
  async list(prefix: string, options: { after?: string; limit?: number } = {}): Promise<{ objects: StoredObject[]; truncated: boolean }> {
    const limit = options.limit ?? LIST_PAGE;
    const objects: StoredObject[] = [];
    let after = options.after;
    while (objects.length < limit) {
      const response = await this.request('GET', '', undefined, {
        'list-type': '2',
        'max-keys': String(Math.min(LIST_PAGE, limit - objects.length)),
        prefix,
        ...(after === undefined ? {} : { 'start-after': after }),
      });
      if (response.status === 404) return { objects, truncated: false };
      if (!response.ok) throw new SnapshotStoreError(response.status);
      const xml = await response.text();
      const page = [...xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)].flatMap(([, entry = '']) => {
        const key = /<Key>([\s\S]*?)<\/Key>/.exec(entry)?.[1];
        const modified = new Date(/<LastModified>([^<]*)<\/LastModified>/.exec(entry)?.[1] ?? '');
        return key === undefined ? [] : [{ key: unescapeXml(key), lastModified: Number.isNaN(modified.getTime()) ? undefined : modified }];
      });
      objects.push(...page);
      const last = page.at(-1);
      const more = /<IsTruncated>\s*true\s*<\/IsTruncated>/.test(xml);
      // A page that says there is more and holds nothing would be asked for again for ever.
      if (!more || last === undefined) return { objects, truncated: false };
      after = last.key;
    }
    return { objects, truncated: true };
  }

  private async ensureBucket(): Promise<void> {
    if (this.bucketReady) return;
    const response = await this.request('PUT', '');
    // 409: the bucket is already ours.
    if (!response.ok && response.status !== 409) throw new SnapshotStoreError(response.status);
    this.bucketReady = true;
  }

  private async request(method: 'GET' | 'PUT' | 'DELETE', key: string, body?: Uint8Array, query: Record<string, string> = {}): Promise<Response> {
    const store = this.store;
    if (store === undefined) throw new SnapshotStoreError(undefined);
    // Written once, in the order and the encoding the signature is made over, and sent as it is.
    const search = Object.keys(query)
      .sort()
      .map((name) => `${encode(name)}=${encode(query[name] ?? '')}`)
      .join('&');
    const url = new URL(`${store.endpoint}/${store.bucket}${key === '' ? '' : `/${encodePath(key)}`}${search === '' ? '' : `?${search}`}`);
    const now = new Date().toISOString().replace(/[-:]|\.\d{3}/g, '');
    const date = now.slice(0, 8);
    const payloadHash = sha256(body ?? '');
    const headers: Record<string, string> = { host: url.host, 'x-amz-content-sha256': payloadHash, 'x-amz-date': now };
    const signedHeaders = Object.keys(headers).sort().join(';');
    const canonical = [
      method,
      url.pathname,
      search,
      ...Object.keys(headers).sort().map((name) => `${name}:${headers[name] ?? ''}`),
      '',
      signedHeaders,
      payloadHash,
    ].join('\n');
    const scope = `${date}/${REGION}/s3/aws4_request`;
    const signingKey = ['s3', 'aws4_request'].reduce<Buffer>((key_, part) => hmac(key_, part), hmac(hmac(`AWS4${store.secretKey}`, date), REGION));
    const signature = hmac(signingKey, ['AWS4-HMAC-SHA256', now, scope, sha256(canonical)].join('\n')).toString('hex');
    try {
      return await fetch(url, {
        method,
        headers: {
          ...headers,
          authorization: `AWS4-HMAC-SHA256 Credential=${store.accessKey}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
        },
        ...(body === undefined ? {} : { body: Buffer.from(body) }),
        redirect: 'error',
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch {
      // A fetch error can quote the request, signature included; only the fact is passed on.
      throw new SnapshotStoreError(undefined);
    }
  }
}
