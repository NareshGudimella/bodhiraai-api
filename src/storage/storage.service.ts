import {
  DeleteObjectCommand,
  DeleteObjectsCommand,
  GetObjectCommand,
  HeadBucketCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { Upload } from '@aws-sdk/lib-storage';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { Injectable, Logger } from '@nestjs/common';
import { IntegrationSettingsService } from '../integrations/integration-settings.service';
import { isConfigured, type StorageConfig } from '../integrations/integrations';
import { ApiException } from '../common/http/api.exception';
import { createReadStream, createWriteStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import type { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileKeyOf, FILES_PREFIX } from './file-url';
import { strRandom, strSlug } from './laravel-str';
import { faststart, isFaststart } from './mp4-faststart';
import {
  checkUpload,
  type IncomingFile,
  type UploadCategory,
} from './upload-rules';
import { fitImage } from './image-fit';

/** 503 for every upload and storage call while Integrations → Storage isn't configured. */
export const STORAGE_NOT_CONFIGURED =
  'File storage is not configured. Set up R2 or S3 in Super Admin → Integrations → Storage.';

/**
 * S3 client from the Integrations → Storage settings: Cloudflare R2 with an
 * account id (region `auto`, the account's endpoint), AWS S3 with a region
 * (that region's endpoint), or any S3-compatible server at `endpoint`
 * (MinIO). R2_ENDPOINT (test-only knob, env) overrides the endpoint: tests
 * use a local stub.
 */
export function createS3Client(cfg: StorageConfig): S3Client {
  const endpoint =
    process.env.R2_ENDPOINT ||
    cfg.endpoint ||
    (cfg.account_id
      ? `https://${cfg.account_id}.r2.cloudflarestorage.com`
      : undefined);
  return new S3Client({
    region: cfg.region || (cfg.account_id ? 'auto' : 'us-east-1'),
    endpoint,
    // AWS uses virtual-hosted buckets; R2, MinIO and the stub take the bucket in the path.
    forcePathStyle: !!endpoint,
    // R2 rejects the SDK's default CRC32 trailer/checksum params (presigned PUTs from browsers too).
    requestChecksumCalculation: 'WHEN_REQUIRED',
    responseChecksumValidation: 'WHEN_REQUIRED',
    credentials: {
      accessKeyId: cfg.access_key_id ?? '',
      secretAccessKey: cfg.secret_access_key ?? '',
    },
  });
}

/** The public base URL that stored keys are appended to. */
export function publicBaseOf(cfg: StorageConfig): string {
  return (cfg.public_url ?? '').replace(/\/$/, '');
}

export interface StoreOptions {
  /** security: not in legacy. Store in the private bucket and return `/files/<key>`. */
  private?: boolean;
  /** not in legacy (2026-11-30): longest side kept for an image (image-fit.ts); default 2560. */
  maxSide?: number;
}

/**
 * File storage for uploads (port of FileUploadService::store / storeCloud / delete).
 *
 * Cloudflare R2 or AWS S3 (S3 API), from Integrations → Storage. not in
 * legacy (2026-11-26): keys, buckets and the public URL (the bucket's public
 * domain, e.g. https://files.bodhira.ai) come from the panel, read on every
 * use; the S3 client is rebuilt when they change, so a save applies without a
 * restart. not in legacy (2026-11-30): there is no local-disk fallback in any
 * environment; until storage is configured every upload and storage call
 * answers 503 (STORAGE_NOT_CONFIGURED). Development uses real buckets or a
 * local S3-compatible server (MinIO) through the `endpoint` field.
 * Test-only env override: R2_ENDPOINT.
 *
 * Stored URLs are absolute (the public URL plus the key).
 *
 * Private files (invoices) never get a public URL: they go to the private
 * bucket. Read them back with getPrivate().
 *
 * security: not in legacy. Uploads for private columns (avatars, school logos,
 * lesson files and thumbnails, assignment attachments and submissions) pass
 * `{ private: true }`: the bytes go to the private bucket under the same key
 * layout and the call returns `/files/<key>`, which responses sign
 * (file-url.ts). Invoices share the bucket but are never signable.
 */
/** Key prefix of lesson videos waiting for their `video-transcode` job (content.controller). */
export const VIDEO_IMPORTS_PREFIX = 'video-imports/';

/**
 * not in legacy: the bucket of a private key. Lesson video uploads go to
 * `video_bucket` when one is set (private, only the transcode worker reads
 * them); everything else private to `private_bucket`. Never falls
 * back to the public bucket: keys like invoice numbers are guessable.
 */
export function privateBucketFor(cfg: StorageConfig, key: string): string {
  if (key.startsWith(VIDEO_IMPORTS_PREFIX) && cfg.video_bucket)
    return cfg.video_bucket;
  if (!cfg.private_bucket)
    throw new Error('The private bucket is not configured');
  return cfg.private_bucket;
}

@Injectable()
export class StorageService {
  private readonly logger = new Logger(StorageService.name);
  private s3: { key: string; client: S3Client } | null = null;

  constructor(private readonly settings: IntegrationSettingsService) {}

  /** The storage settings; 503 while Integrations → Storage isn't configured. */
  async config(): Promise<StorageConfig> {
    const cfg = await this.settings.get('storage');
    if (!isConfigured('storage', cfg))
      throw new ApiException(STORAGE_NOT_CONFIGURED, 503);
    return cfg;
  }

  private privateBucket(cfg: StorageConfig, key: string) {
    return privateBucketFor(cfg, key);
  }

  /** The S3 client for these settings; rebuilt when they change. */
  private client(cfg: StorageConfig): S3Client {
    const key = JSON.stringify([
      cfg.account_id,
      cfg.region,
      cfg.endpoint,
      cfg.access_key_id,
      cfg.secret_access_key,
    ]);
    if (this.s3?.key !== key) {
      this.s3?.client.destroy();
      this.s3 = { key, client: createS3Client(cfg) };
    }
    return this.s3.client;
  }

  /**
   * not in legacy: the super admin's "Test" for storage: HeadBucket on each
   * configured bucket with the saved settings. Throws on the first failure.
   */
  async testBuckets(): Promise<string[]> {
    const cfg = await this.settings.get('storage');
    const s3 = this.client(cfg);
    const buckets = [cfg.bucket, cfg.private_bucket, cfg.video_bucket].filter(
      (b): b is string => !!b,
    );
    if (!buckets.length) throw new Error('No bucket is configured.');
    for (const Bucket of buckets) {
      try {
        await s3.send(new HeadBucketCommand({ Bucket }));
      } catch (e) {
        const name = (e as { name?: string }).name ?? 'Error';
        throw new Error(`Bucket ${Bucket}: ${name}`, { cause: e });
      }
    }
    return buckets;
  }

  /** `<slug>-<8 random>.<ext>` from the client file name (legacy naming). */
  private fileName(file: IncomingFile, ext: string) {
    const base = file.originalname.replace(/\.[^.]*$/, '');
    return `${strSlug(base) || 'file'}-${strRandom(8)}.${ext}`;
  }

  private async put(
    key: string,
    file: IncomingFile,
    contentType: string,
    opts: StoreOptions = {},
  ) {
    if (opts.private) {
      await this.putPrivate(key, file.buffer, contentType);
      return `${FILES_PREFIX}${key}`;
    }
    const cfg = await this.config();
    await this.client(cfg).send(
      new PutObjectCommand({
        Bucket: cfg.bucket ?? '',
        Key: key,
        Body: file.buffer,
        ContentType: contentType,
        CacheControl: 'public, max-age=31536000, immutable',
      }),
    );
    return `${publicBaseOf(cfg)}/${key}`;
  }

  /** FileUploadService::store: validated upload under `<folder>/`. Returns the public URL. */
  async store(
    file: IncomingFile,
    category: UploadCategory,
    folder: string,
    opts: StoreOptions = {},
  ) {
    const { ext, contentType } = checkUpload(file, category);
    if (category === 'image') file = await this.fit(file, ext, opts);
    // Post-process MP4s so browsers can start playback immediately.
    if (category === 'video' && ext === 'mp4' && !isFaststart(file.buffer)) {
      try {
        file = { ...file, buffer: faststart(file.buffer) };
      } catch (e) {
        // Don't fail the upload over post-processing (legacy logs a warning too).
        this.logger.warn(`Mp4Faststart failed: ${String(e)}`);
      }
    }
    return this.put(
      `${folder.replace(/^\/|\/$/g, '')}/${this.fileName(file, ext)}`,
      file,
      contentType,
      opts,
    );
  }

  /** Resolution check and resize of a type-checked image (image-fit.ts). */
  private async fit(file: IncomingFile, ext: string, opts: StoreOptions) {
    const buffer = await fitImage(file.buffer, ext, opts.maxSide);
    return buffer === file.buffer
      ? file
      : { ...file, buffer, size: buffer.length };
  }

  /** Storage::disk('public')->put($path, $bytes) for already-validated bytes. Returns the public URL. */
  async putBytes(
    key: string,
    bytes: Buffer,
    contentType: string,
    opts: StoreOptions = {},
  ) {
    return this.put(
      key,
      { buffer: bytes, size: bytes.length, originalname: key },
      contentType,
      opts,
    );
  }

  /** FileUploadService::storeCloud: date-bucketed `cloud/YYYY/MM/DD/` (avatars, images). */
  async storeCloud(
    file: IncomingFile,
    category: UploadCategory = 'image',
    opts: StoreOptions = {},
  ) {
    const { ext, contentType } = checkUpload(file, category);
    if (category === 'image') file = await this.fit(file, ext, opts);
    const day = new Date().toISOString().slice(0, 10).replace(/-/g, '/');
    return this.put(
      `cloud/${day}/${this.fileName(file, ext)}`,
      file,
      contentType,
      opts,
    );
  }

  /**
   * Delete a file this service stored (best-effort, logged; never a 503: with
   * no storage configured there is nothing to delete). Other values (external
   * links) are left alone. security: not in legacy: `/files/<key>` values
   * delete from the private bucket (never an invoice: fileKeyOf refuses
   * forbidden keys).
   */
  async delete(url: string | null | undefined) {
    const privateKey = fileKeyOf(url);
    if (privateKey !== null) return this.deletePrivate(privateKey);
    if (!url) return;
    try {
      const cfg = await this.config();
      const base = publicBaseOf(cfg);
      if (!base || !url.startsWith(`${base}/`)) return;
      const key = url.slice(base.length + 1);
      await this.client(cfg).send(
        new DeleteObjectCommand({ Bucket: cfg.bucket ?? '', Key: key }),
      );
    } catch (e) {
      this.logger.warn(`Could not delete ${url}: ${String(e)}`);
    }
  }

  /** Remove a private object (best-effort, logged like delete()). */
  async deletePrivate(key: string) {
    try {
      const cfg = await this.config();
      await this.client(cfg).send(
        new DeleteObjectCommand({
          Bucket: this.privateBucket(cfg, key),
          Key: key,
        }),
      );
    } catch (e) {
      this.logger.warn(`Could not delete private ${key}: ${String(e)}`);
    }
  }

  /**
   * not in legacy: removes every private object under `hls/…/` (best-effort,
   * logged). Only HLS prefixes: a wrong prefix must never wipe other files.
   */
  async deletePrivatePrefix(prefix: string) {
    if (!/^hls\/[^/.]+\/[^/.]+\/$/.test(prefix))
      throw new Error('Not an HLS prefix');
    try {
      const cfg = await this.config();
      const client = this.client(cfg);
      const Bucket = this.privateBucket(cfg, prefix);
      let ContinuationToken: string | undefined;
      do {
        const page = await client.send(
          new ListObjectsV2Command({
            Bucket,
            Prefix: prefix,
            ContinuationToken,
          }),
        );
        const Objects = (page.Contents ?? []).flatMap((o) =>
          o.Key ? [{ Key: o.Key }] : [],
        );
        if (Objects.length)
          await client.send(
            new DeleteObjectsCommand({ Bucket, Delete: { Objects } }),
          );
        ContinuationToken = page.NextContinuationToken;
      } while (ContinuationToken);
    } catch (e) {
      this.logger.warn(`Could not delete private ${prefix}*: ${String(e)}`);
    }
  }

  /** Store bytes at `key` without a public URL (Storage::disk('public')->put for files only the API serves). */
  async putPrivate(key: string, bytes: Buffer, contentType: string) {
    const cfg = await this.config();
    await this.client(cfg).send(
      new PutObjectCommand({
        Bucket: this.privateBucket(cfg, key),
        Key: key,
        Body: bytes,
        ContentType: contentType,
      }),
    );
  }

  /**
   * not in legacy: a presigned, time-limited link to a private object for an
   * outside service to fetch. Never stored or shown to users.
   */
  async presignPrivate(key: string, ttl: number): Promise<string> {
    const cfg = await this.config();
    return getSignedUrl(
      this.client(cfg),
      new GetObjectCommand({
        Bucket: this.privateBucket(cfg, key),
        Key: key,
      }),
      { expiresIn: ttl },
    );
  }

  /** A private file's bytes, or null when it doesn't exist. */
  async getPrivate(key: string): Promise<Buffer | null> {
    try {
      const res = await this.openPrivate(key);
      return res ? Buffer.from(await res.body.transformToByteArray()) : null;
    } catch (e) {
      if ((e as { name?: string }).name === 'NoSuchKey') return null;
      throw e;
    }
  }

  /**
   * A private object's body stream (optionally bytes `range`, inclusive) and
   * metadata, or null when it doesn't exist. Throws NoSuchKey from GetObject.
   */
  async openPrivate(key: string, range?: { start: number; end: number }) {
    const cfg = await this.config();
    const res = await this.client(cfg).send(
      new GetObjectCommand({
        Bucket: this.privateBucket(cfg, key),
        Key: key,
        Range: range ? `bytes=${range.start}-${range.end}` : undefined,
      }),
    );
    return res.Body
      ? {
          body: res.Body as Readable & {
            transformToByteArray(): Promise<Uint8Array>;
          },
          res,
        }
      : null;
  }

  // ---- not in legacy: large lesson videos (docs/video-hls-contract.md) ----

  /** `video-imports/<folder>/<slug>-<rand>.<ext>`, the key `store()` would build for a private video. */
  videoImportKey(folder: string, filename: string, ext: string) {
    return `${VIDEO_IMPORTS_PREFIX}${folder}/${this.fileName({ originalname: filename } as IncomingFile, ext)}`;
  }

  /** Size in bytes of a private object, or null when it doesn't exist. */
  async sizeOfPrivate(key: string): Promise<number | null> {
    return (await this.headPrivate(key))?.ContentLength ?? null;
  }

  /** HeadObject on a private object, or null when it doesn't exist. */
  async headPrivate(key: string) {
    try {
      const cfg = await this.config();
      return await this.client(cfg).send(
        new HeadObjectCommand({
          Bucket: this.privateBucket(cfg, key),
          Key: key,
        }),
      );
    } catch (e) {
      if (
        ['NotFound', 'NoSuchKey'].includes((e as { name?: string }).name ?? '')
      )
        return null;
      throw e;
    }
  }

  /**
   * Streams `body` into a private object: multipart upload (16 MB parts, 4
   * in flight, so ~64 MB in memory whatever the size; aborted on error). The
   * caller deletes the key on failure.
   */
  async putPrivateStream(key: string, body: Readable, contentType: string) {
    const cfg = await this.config();
    await new Upload({
      client: this.client(cfg),
      params: {
        Bucket: this.privateBucket(cfg, key),
        Key: key,
        Body: body,
        ContentType: contentType,
      },
      partSize: 16 * 1024 * 1024,
      queueSize: 4,
      leavePartsOnError: false,
    }).done();
  }

  /** Streams a private object to `dest` (never held in memory). */
  async downloadPrivate(key: string, dest: string) {
    const res = await this.openPrivate(key);
    if (!res) throw new Error('The uploaded original is missing');
    await pipeline(res.body, createWriteStream(dest));
  }

  /** putPrivate from a file on disk, streamed. */
  async putPrivateFile(key: string, path: string, contentType: string) {
    const cfg = await this.config();
    await this.client(cfg).send(
      new PutObjectCommand({
        Bucket: this.privateBucket(cfg, key),
        Key: key,
        Body: createReadStream(path),
        ContentLength: (await stat(path)).size,
        ContentType: contentType,
      }),
    );
  }
}
