import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http';
import type { AddressInfo } from 'node:net';
import type { StorageConfig } from '../src/integrations/integrations';

/**
 * not in legacy (2026-11-30): an in-process S3-compatible server for tests
 * (uploads need R2 or S3; there is no local disk). Path-style requests
 * `/<bucket>/<key>`: PutObject, GetObject (Range), HeadObject, DeleteObject(s),
 * ListObjectsV2, multipart upload and HeadBucket, as StorageService uses them.
 * Signatures are not checked. Suites set R2_ENDPOINT to `endpoint` and the
 * storage settings with stubIntegrations(app).set('storage', STUB_STORAGE).
 */
export interface S3Stub {
  /** Use as R2_ENDPOINT. */
  endpoint: string;
  /** "<bucket>/<key>" → object. */
  objects: Map<string, { body: Buffer; type: string; modified: Date }>;
  calls: { method: string; url: string; headers: IncomingMessage['headers'] }[];
  /** HeadBucket status per bucket (default 200). */
  bucketStatus: Record<string, number>;
  close(): Promise<void>;
}

/** Complete storage settings pointing at the stub's buckets. */
export const STUB_STORAGE: StorageConfig = {
  account_id: 'stub',
  region: null,
  endpoint: null,
  access_key_id: 'AKIDSTUB',
  secret_access_key: 'stub-secret',
  bucket: 'public-e2e',
  public_url: 'https://files.e2e.test',
  private_bucket: 'private-e2e',
  video_bucket: null,
};

/** The payload of an `aws-chunked` body (streamed uploads), else the body itself. */
function unchunk(req: IncomingMessage, body: Buffer): Buffer {
  const sha = String(req.headers['x-amz-content-sha256'] ?? '');
  if (
    !sha.startsWith('STREAMING-') &&
    !String(req.headers['content-encoding'] ?? '').includes('aws-chunked')
  )
    return body;
  const out: Buffer[] = [];
  let at = 0;
  for (;;) {
    const eol = body.indexOf('\r\n', at);
    if (eol < 0) break;
    const size = parseInt(body.subarray(at, eol).toString().split(';')[0], 16);
    if (!size) break;
    out.push(body.subarray(eol + 2, eol + 2 + size));
    at = eol + 2 + size + 2;
  }
  return Buffer.concat(out);
}

const xml = (res: ServerResponse, body: string, status = 200) => {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/xml');
  res.end(`<?xml version="1.0" encoding="UTF-8"?>${body}`);
};
const esc = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const unesc = (s: string) =>
  s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');

export async function startS3Stub(): Promise<S3Stub> {
  const objects: S3Stub['objects'] = new Map();
  const calls: S3Stub['calls'] = [];
  const bucketStatus: Record<string, number> = {};
  const uploads = new Map<string, Buffer[]>();
  let nextUpload = 0;

  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const url = req.url ?? '';
      calls.push({ method: req.method ?? '', url, headers: req.headers });
      const [path, qs = ''] = url.split('?');
      const q = new URLSearchParams(qs);
      const [, bucket = '', ...rest] = path.split('/');
      const key = decodeURIComponent(rest.join('/'));
      const id = `${bucket}/${key}`;
      const body = unchunk(req, Buffer.concat(chunks));
      res.setHeader('ETag', '"e"');

      if (!key) {
        if (req.method === 'HEAD') {
          res.statusCode = bucketStatus[bucket] ?? 200;
          return res.end();
        }
        if (req.method === 'POST' && q.has('delete')) {
          for (const m of body.toString().matchAll(/<Key>(.*?)<\/Key>/g))
            objects.delete(`${bucket}/${unesc(m[1])}`);
          return xml(res, '<DeleteResult></DeleteResult>');
        }
        if (req.method === 'GET' && q.get('list-type') === '2') {
          const prefix = `${bucket}/${q.get('prefix') ?? ''}`;
          const keys = [...objects.keys()]
            .filter((k) => k.startsWith(prefix))
            .map((k) => k.slice(bucket.length + 1));
          return xml(
            res,
            `<ListBucketResult><Name>${bucket}</Name><KeyCount>${keys.length}</KeyCount><IsTruncated>false</IsTruncated>${keys
              .map((k) => `<Contents><Key>${esc(k)}</Key></Contents>`)
              .join('')}</ListBucketResult>`,
          );
        }
      }
      if (req.method === 'POST' && q.has('uploads')) {
        const uploadId = `u${++nextUpload}`;
        uploads.set(uploadId, []);
        return xml(
          res,
          `<InitiateMultipartUploadResult><Bucket>${bucket}</Bucket><Key>${esc(key)}</Key><UploadId>${uploadId}</UploadId></InitiateMultipartUploadResult>`,
        );
      }
      const uploadId = q.get('uploadId');
      if (uploadId !== null) {
        const parts = uploads.get(uploadId);
        if (!parts)
          return xml(res, '<Error><Code>NoSuchUpload</Code></Error>', 404);
        if (req.method === 'PUT') {
          parts[Number(q.get('partNumber')) - 1] = body;
          return res.end();
        }
        if (req.method === 'POST') {
          objects.set(id, {
            body: Buffer.concat(parts),
            type: 'application/octet-stream',
            modified: new Date(),
          });
          uploads.delete(uploadId);
          return xml(
            res,
            `<CompleteMultipartUploadResult><Bucket>${bucket}</Bucket><Key>${esc(key)}</Key><ETag>"e"</ETag></CompleteMultipartUploadResult>`,
          );
        }
        uploads.delete(uploadId); // DELETE: abort
        res.statusCode = 204;
        return res.end();
      }
      if (req.method === 'PUT') {
        objects.set(id, {
          body,
          type: String(
            req.headers['content-type'] ?? 'application/octet-stream',
          ),
          modified: new Date(),
        });
        return res.end();
      }
      if (req.method === 'DELETE') {
        objects.delete(id);
        res.statusCode = 204;
        return res.end();
      }
      const obj = objects.get(id);
      if (!obj) {
        if (req.method === 'HEAD') {
          res.statusCode = 404;
          return res.end();
        }
        return xml(res, '<Error><Code>NoSuchKey</Code></Error>', 404);
      }
      let data = obj.body;
      const range = /^bytes=(\d+)-(\d+)$/.exec(String(req.headers.range ?? ''));
      if (range) {
        const [start, end] = [Number(range[1]), Number(range[2])];
        data = obj.body.subarray(start, end + 1);
        res.statusCode = 206;
        res.setHeader(
          'Content-Range',
          `bytes ${start}-${start + data.length - 1}/${obj.body.length}`,
        );
      }
      res.setHeader('Content-Type', obj.type);
      res.setHeader('Last-Modified', obj.modified.toUTCString());
      res.setHeader('Content-Length', String(data.length));
      res.end(req.method === 'HEAD' ? undefined : data);
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return {
    endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    objects,
    calls,
    bucketStatus,
    close: () =>
      new Promise<void>((r) => {
        server.close(() => r());
        server.closeAllConnections(); // the SDK keeps sockets alive
      }),
  };
}
